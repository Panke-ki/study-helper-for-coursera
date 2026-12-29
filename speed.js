// Study Helper for Coursera – работает в мире страницы (world: MAIN).
// Плеер Coursera сам сбрасывает скорость видео до 2×. Пока помощник ставит
// атрибут data-ch-speed на <html>, любые попытки страницы поменять скорость
// превращаются в нашу скорость, а страница при чтении видит не больше 2×.
(() => {
  if (window.__chSpeedPatched) return;
  const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  if (!d || !d.set) return;
  window.__chSpeedPatched = true;
  const want = () => parseFloat(document.documentElement.dataset.chSpeed || '0') || 0;
  Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
    configurable: true,
    enumerable: d.enumerable,
    get() { const r = d.get.call(this); return want() ? Math.min(r, 2) : r; },
    set(v) { const w = want(); d.set.call(this, w || v); }
  });
})();

// ---------- Видео не останавливается, когда вкладка не на экране ----------
// Плеер Coursera узнает об уходе на другую вкладку или в другое приложение через Page
// Visibility API и потерю фокуса и ставит видео на паузу. На страницах видео отвечаем,
// что вкладка видна. На остальных страницах (тесты, задания) ничего не меняем.
// content.js живет в другом мире и по-прежнему видит настоящий document.hidden.
(() => {
  if (window.__chVisiblePatched) return;
  window.__chVisiblePatched = true;
  // Адрес проверяем каждый раз: Coursera меняет страницы без перезагрузки
  const onLecture = () => /^\/learn\/[^/]+\/lecture\//.test(location.pathname);

  const fake = (name, value) => {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, name);
    if (!d || !d.get) return;
    Object.defineProperty(Document.prototype, name, { ...d, get() { return onLecture() ? value : d.get.call(this); } });
  };
  fake('hidden', false);
  fake('visibilityState', 'visible');
  fake('webkitHidden', false);
  fake('webkitVisibilityState', 'visible');
  const realHasFocus = Document.prototype.hasFocus;
  Document.prototype.hasFocus = function () { return onLecture() || realHasFocus.call(this); };

  // Скрипт запущен раньше сайта, поэтому этот слушатель первый и до сайта событие не доходит
  const swallow = (e) => { if (onLecture()) e.stopImmediatePropagation(); };
  window.addEventListener('visibilitychange', swallow, true);
  window.addEventListener('webkitvisibilitychange', swallow, true);
  // blur глушим только у самого окна: полям ввода он нужен. И только при настоящем уходе –
  // при клике во встроенный фрейм страница фокус сохраняет.
  window.addEventListener('blur', (e) => {
    if (e.target === window && !realHasFocus.call(document)) swallow(e);
  }, true);
})();

// ---------- Снифер запросов прогресса Coursera ----------
// Ловим настоящие запросы плеера/сайта, которыми Coursera засчитывает видео и ридинги.
// Пойманное уходит в content.js; здесь ничего не копится и в консоль не пишется.
// Тела запросов и параметры адреса не передаем: postMessage слышат все скрипты страницы
// и другие расширения, а в теле бывают пароль (вход в аккаунт) и личные данные.
(() => {
  if (window.__chSniffPatched) return;
  window.__chSniffPatched = true;

  // Ловим ВСЕ, что уходит на API Coursera не-GET'ом: среди этого и события прогресса.
  // Узкий фильтр раньше пропускал события (часть летит через sendBeacon / другие пути).
  const INTERESTING = /coursera\.org\/api\/|coursera\.org\/graphql|^\/api\/|videoEvents|Completion|progress|supplement/i;
  // eventing/* НЕ фильтруем: похоже, прогресс просмотра уходит именно туда (sendBeacon)
  const NOISE = /client-gateway\/eval|imageproxy|cloudfront/i;
  // Из заголовков берем только нужные, без CSRF-токенов: их content.js читает из cookie сам
  const SAFE_HEADERS = /^(x-coursera-application|x-coursera-version|x-requested-with|accept-language)$/i;
  const safeHeaders = (headers) => {
    if (!headers || typeof headers !== 'object') return null;
    try {
      const all = headers instanceof Headers || Array.isArray(headers) ? [...headers] : Object.entries(headers);
      return Object.fromEntries(all.filter(([k, v]) => SAFE_HEADERS.test(k) && typeof v === 'string'));
    } catch (_) { return null; }
  };

  const record = (method, url, status, headers) => {
    if (!INTERESTING.test(url) || NOISE.test(url)) return;
    try {
      window.postMessage({
        type: 'CH_SNIFF_CALL',
        method, url: String(url).split(/[?#]/)[0], status,
        headers: safeHeaders(headers)
      }, location.origin);
    } catch (_) {}
  };

  // fetch
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = (typeof input === 'string' ? input : input?.url) || '';
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const headers = init?.headers;
    const p = origFetch.apply(this, arguments);
    if (INTERESTING.test(url) && method !== 'GET') {
      p.then(res => record(method, url, res.status, headers)).catch(() => record(method, url, 'ERR', headers));
    }
    return p;
  };

  // XMLHttpRequest
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send, origSetHeader = XHR.setRequestHeader;
  XHR.open = function (method, url) { this.__chMethod = (method || 'GET').toUpperCase(); this.__chUrl = url || ''; this.__chHeaders = {}; return origOpen.apply(this, arguments); };
  XHR.setRequestHeader = function (k, v) { try { (this.__chHeaders ||= {})[k] = v; } catch (_) {} return origSetHeader.apply(this, arguments); };
  XHR.send = function () {
    if (INTERESTING.test(this.__chUrl || '') && this.__chMethod !== 'GET') {
      this.addEventListener('loadend', () => record(this.__chMethod, this.__chUrl, this.status, this.__chHeaders));
    }
    return origSend.apply(this, arguments);
  };

  // sendBeacon – через него часто уходят события прогресса/аналитики
  if (navigator.sendBeacon) {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      try { record('BEACON', String(url || ''), null, null); } catch (_) {}
      return origBeacon(url, data);
    };
  }
})();
