(function () {
  const isTop = window === window.top;

  // Журнал запросов для панели. Объявлен здесь, а не рядом со своими функциями:
  // injectPanel() зовет renderLog(), а слушатель CH_SNIFF_CALL – uiLogPush(),
  // и оба срабатывают раньше. Объявления let/const не поднимаются, поэтому
  // ниже по файлу они роняли панель на ReferenceError прямо при запуске.
  let logOpen = false, courseOpen = false; // открыт журнал; открыта вкладка с кнопками «Непройденный»
  // Карточка «Курс»: объявлена здесь по той же причине
  const course = { slug: '', items: null, done: null, id: '', userId: null, key: '', at: 0, busy: false };
  const ITEM_KINDS = {
    lecture: 'Видео', supplement: 'Чтение', ungradedWidget: 'Плагин', ungradedLti: 'Лаба', gradedLti: 'Лаба',
    ungradedLab: 'Лаба', quiz: 'Тест', exam: 'Тест', peer: 'Взаимная проверка', discussionPrompt: 'Обсуждение',
    programming: 'Задание', 'assignment-submission': 'Задание'
  };
  const uiLog = [];
  // Пауза автоскипа на время наших собственных прогонов. Раньше для этого
  // снимали галочку и писали ch_autoskip=0 – то есть молча затирали настройку
  // пользователя, и после одного нажатия автоскип не включался уже никогда.
  // Теперь галочка не трогается: ее состояние – твое, этот флаг – наш.
  let skipSuspended = false;
  const esc = (t) => String(t).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

  let statusEl = null;
  let panel = null;
  let levelEl = null;
  let uiAbort = null;      // слушатели окна панели
  let uiShow = () => {};   // развернуть панель
  let writeBusy = () => {};
  // Пока ИИ пишет ответы, автоскип не должен затирать строку состояния своим
  // «Жду галочку...» – из-за этого казалось, что кнопка вообще ничего не делает.
  let aiBusy = false;
  // Итог «Написать ответ» для панели: ответы уже стоят на странице, поэтому текст здесь
  // показываем сам только для полей, куда вставить не вышло. from – отчеты по фреймам:
  // { total, items: [{ title, text, ok }] }, у поля без ответа ИИ text пустой.
  // next – страница, где нажали кнопку: первый отчет с нее заменяет прошлые.
  // open – показан ли текст: null – решаем сами, иначе как выбрал пользователь.
  const written = { path: '', next: '', open: null, from: new Map() };
  let renderAnswer = () => {};
  function takeAnswer({ from, total, items }) {
    if (!Array.isArray(items)) return;
    if (written.next) {
      Object.assign(written, { path: written.next, next: '', open: null });
      written.from.clear();
    }
    written.from.set(from, { total, items });
    renderAnswer();
  }
  let iframeWriters = 0;
  let submitSeen = false; // фрейм нашел у себя работу и отправляет ее

  // Уровень ИИ: 0 Легкий, 1 Обычный, 2 Умный, 3 Максимум
  const LEVELS = [
    { name: 'Легкий', hint: 'flash-lite, быстро' },
    { name: 'Обычный', hint: '3.5-flash' },
    { name: 'Умный', hint: 'Groq gpt-oss-120b → новые Gemini' },
    { name: 'Максимум', hint: 'Gemini Pro (если есть) → Groq → OpenRouter → остальные ИИ' }
  ];
  // Настройки панели. Лежат в хранилище расширения: в localStorage сайта любой скрипт страницы
  // мог сам включить авто-скип или скриншоты. Состояние берем отсюда, а не из галочек: панель –
  // часть страницы, и галочку в ней скрипт тоже может переставить.
  const settings = {
    autoskip: false, autonext: true, maxpts: false,
    vision: false, // выключено: на снимок попадает все, что видно на вкладке
    hedge: true,   // Gemini молчит – спросить параллельно следующую модель (raceModels в background.js)
    log: false,    // журнал запросов живет только в памяти страницы
    level: 1       // номер в LEVELS
  };
  let renderSettings = () => {}; // показать их на панели
  const optionKey = (name) => 'ch_set_' + name;
  const takeOption = (name, v) => {
    if (name === 'level' ? Number.isInteger(v) && v >= 0 && v < LEVELS.length : typeof v === 'boolean') settings[name] = v;
  };
  const setOption = (name, value) => {
    settings[name] = value;
    try { chrome.storage.local.set({ [optionKey(name)]: value }).catch(() => {}); } catch (_) {}
  };
  try {
    const names = Object.keys(settings);
    chrome.storage.local.get(names.map(optionKey)).then((saved) => {
      names.forEach((name) => takeOption(name, saved[optionKey(name)]));
      renderSettings();
    }).catch(() => {});
    // Эти действуют сразу во всех открытых вкладках, остальные – после перезагрузки страницы
    chrome.storage.onChanged.addListener((ch) => {
      const live = ['autonext', 'vision', 'hedge', 'log'].filter((name) => ch[optionKey(name)]);
      live.forEach((name) => takeOption(name, ch[optionKey(name)].newValue));
      if (live.length) renderSettings();
    });
  } catch (_) {}

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // Уникальный id этой копии скрипта. После обновления расширения старая копия
  // на открытой вкладке "умирает" (chrome.runtime пропадает), но ее панель остается.
  const INSTANCE = Math.random().toString(36).slice(2);
  const alive = () => { try { return !!chrome?.runtime?.id; } catch (_) { return false; } };
  const DEAD_MSG = 'Расширение было обновлено – нажми F5 (перезагрузи страницу).';

  // Связь между фреймами идет через background.js, а не postMessage: так сообщения
  // не может ни прочитать, ни подделать сама страница или чужой фрейм.
  function relay(to, msg) {
    if (!alive()) return;
    try { chrome.runtime.sendMessage({ type: 'CH_RELAY', to, msg }, () => void chrome.runtime.lastError); } catch (_) {}
  }

  // Иконки вместо эмодзи: в тексте пишем :имя:, showText рисует на этом месте SVG цветом текста.
  const ICONS = {
    check: 'M3 8.5l3.5 3.5L13 4.5',
    next: 'M2.5 8h11M9 3.5L13.5 8 9 12.5',
    play: 'M4.5 3v10l8-5z',
    wait: 'M4 2h8M4 14h8M5 2v2.5L8 8l3-3.5V2M5 14v-2.5L8 8l3 3.5V14',
    book: 'M8 4v9.5M8 4C6.5 2.8 4.5 2.5 2 2.5v9.5c2.5 0 4.5.3 6 1.5 1.5-1.2 3.5-1.5 6-1.5V2.5c-2.5 0-4.5.3-6 1.5z'
  };
  const ICON_RE = new RegExp(`:(${Object.keys(ICONS).join('|')}):`);
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    const attrs = {
      class: 'ch-ico', viewBox: '0 0 16 16', width: 14, height: 14, fill: name === 'play' ? 'currentColor' : 'none',
      stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
    };
    for (const k in attrs) svg.setAttribute(k, attrs[k]);
    svg.appendChild(document.createElementNS(NS, 'path')).setAttribute('d', ICONS[name]);
    return svg;
  }
  // split с группой: нечетные куски – имена иконок, четные – обычный текст
  const showText = (el, msg) => el.replaceChildren(...String(msg ?? '').split(ICON_RE).map((p, i) => i % 2 ? icon(p) : p));
  const plainText = (msg) => String(msg ?? '').split(ICON_RE).filter((_, i) => i % 2 === 0).join('').replace(/ {2,}/g, ' ').trim();

  // Что написано в строках состояния. Текст для уведомления берем отсюда: на самой панели
  // его может подменить скрипт страницы.
  const said = { status: '', readings: '' };
  const showStatus = (msg) => { said.status = plainText(msg); showText(statusEl, msg); };

  function setStatus(msg) {
    // statusEl присваивается в середине injectPanel: если там что-то упадет,
    // ссылка останется null и панель онемеет – кнопки работают, а ответа нет.
    // Поэтому добираем элемент по месту и дублируем в консоль.
    if (isTop && !statusEl) statusEl = document.getElementById('ch-status');
    if (isTop && statusEl) {
      showStatus(msg);
    } else if (!isTop) {
      relay('top', { type: 'CH_STATUS', msg });
    }
    try { console.log('[CH]', plainText(msg)); } catch (_) {}
  }

  // ---------- Окно панели: место, размер, сворачивание, вкладки, тема ----------
  function setupWindow() {
    uiAbort?.abort(); // прежняя панель удалена – ее слушатели тоже
    uiAbort = new AbortController();
    const { signal } = uiAbort;
    // BOTTOM – отступ снизу: внизу страницы у Coursera кнопка отправки, ее не закрываем.
    // В низком окне столько места нет – там панель становится ниже, но FREE пикселей оставляет.
    const EDGE = 20, BOTTOM = 180, FREE = 120, GAP = 8, MIN_W = 260, MIN_H = 220;
    const box = panel;
    const $ = (sel) => box.querySelector(sel);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const vw = () => document.documentElement.clientWidth || innerWidth;

    // x, y, w, h – окно; bx, by – круглая кнопка. Нет значения – место по умолчанию, справа внизу.
    let ui = {};
    try { ui = JSON.parse(localStorage.getItem('ch_ui')) || {}; } catch (_) {}
    for (const k of ['x', 'y', 'w', 'h', 'bx', 'by']) if (!Number.isFinite(ui[k])) delete ui[k];
    const save = () => { try { localStorage.setItem('ch_ui', JSON.stringify(ui)); } catch (_) {} };

    // Окно всегда целиком на экране, даже если браузер уменьшили. Сохраненное место при этом
    // не меняем: браузер развернут – панель вернется туда, где стояла.
    const place = () => {
      box.toggleAttribute('data-min', !!ui.min);
      box.style.width = ui.min || !ui.w ? '' : clamp(ui.w, MIN_W, vw() - 2 * GAP) + 'px';
      box.style.height = ui.min || !ui.h ? '' : clamp(ui.h, MIN_H, innerHeight - 2 * GAP) + 'px';
      box.style.maxHeight = ui.min || ui.h || ui.y !== undefined ? '' : Math.max(MIN_H, innerHeight - GAP - FREE) + 'px';
      const w = box.offsetWidth, h = box.offsetHeight;
      const x = ui.min ? ui.bx : ui.x, y = ui.min ? ui.by : ui.y;
      box.style.left = clamp(x ?? vw() - w - EDGE, GAP, Math.max(GAP, vw() - w - GAP)) + 'px';
      box.style.top = clamp(y ?? innerHeight - h - BOTTOM, GAP, Math.max(GAP, innerHeight - h - GAP)) + 'px';
    };

    // Общая часть перетаскивания: begin запоминает начало и отдает функцию сдвига
    let moved = false;
    const track = (el, begin) => el.addEventListener('pointerdown', (e) => {
      moved = false;
      if (e.button || e.target.closest('#ch-min')) return;
      const step = begin(box.getBoundingClientRect(), el);
      const drag = new AbortController();
      try { el.setPointerCapture(e.pointerId); } catch (_) {}
      const on = (type, fn) => window.addEventListener(type, fn, { signal: drag.signal });
      on('pointermove', (ev) => {
        const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
        if (!moved && Math.hypot(dx, dy) < 4) return; // дрогнула рука при клике
        moved = true;
        box.classList.add('ch-moving');
        step(dx, dy);
        place();
      });
      const end = () => { drag.abort(); box.classList.remove('ch-moving'); if (moved) save(); };
      on('pointerup', end);
      on('pointercancel', end);
    }, { signal });

    const move = (r) => (dx, dy) => {
      const x = clamp(r.left + dx, GAP, Math.max(GAP, vw() - r.width - GAP));
      const y = clamp(r.top + dy, GAP, Math.max(GAP, innerHeight - r.height - GAP));
      if (ui.min) { ui.bx = x; ui.by = y; } else { ui.x = x; ui.y = y; }
    };
    track($('.ch-head'), move);
    track($('.ch-bubble'), move);
    box.querySelectorAll('.ch-size').forEach((el) => track(el, (r) => (dx, dy) => {
      const dir = el.dataset.dir;
      ui.x = r.left; ui.y = r.top;
      if (dir.includes('e')) ui.w = clamp(r.width + dx, MIN_W, vw() - GAP - r.left);
      if (dir.includes('w')) { ui.w = clamp(r.width - dx, MIN_W, r.right - GAP); ui.x = r.right - ui.w; }
      if (dir.includes('s')) ui.h = clamp(r.height + dy, MIN_H, innerHeight - GAP - r.top);
      if (dir.includes('n')) { ui.h = clamp(r.height - dy, MIN_H, r.bottom - GAP); ui.y = r.bottom - ui.h; }
    }));

    const setMin = (min) => { ui.min = min; save(); place(); };
    const reset = () => { for (const k of ['x', 'y', 'w', 'h', 'bx', 'by']) delete ui[k]; save(); place(); };
    uiShow = () => { if (ui.min) setMin(false); };
    $('#ch-min').addEventListener('click', () => setMin(true));
    $('.ch-bubble').addEventListener('click', () => { if (!moved) setMin(false); moved = false; });
    $('.ch-head').addEventListener('dblclick', (e) => { if (!onVer && !e.target.closest('#ch-min')) reset(); });
    // Пасхалка: 5 быстрых нажатий на номер версии. На работу не влияет.
    // Считаем pointerdown: из-за setPointerCapture click приходит на всю шапку, а не на номер.
    let onVer = false, verHits = 0, verAt = 0;
    $('.ch-head').addEventListener('pointerdown', (e) => {
      onVer = !e.button && !!e.target.closest('.ch-ver');
      verHits = !onVer ? 0 : e.timeStamp - verAt < 600 ? verHits + 1 : 1;
      verAt = e.timeStamp;
      if (verHits === 5) { verHits = 0; $('.ch-egg').hidden = false; place(); }
    });
    $('#ch-egg-close').addEventListener('click', () => { $('.ch-egg').hidden = true; place(); });
    $('#ch-ui-reset').addEventListener('click', reset);
    window.addEventListener('keydown', (e) => {
      if (!alive() || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.code !== 'KeyH' || e.repeat) return;
      e.preventDefault();
      setMin(!ui.min);
    }, { signal, capture: true });

    const setTab = (name) => {
      ui.tab = name;
      logOpen = name === 'more';
      courseOpen = name !== 'more';
      box.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
      box.querySelectorAll('[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
      renderLog();
      renderCourse();
      place();
    };
    box.querySelectorAll('[data-tab]').forEach((t) => t.addEventListener('click', () => { setTab(t.dataset.tab); save(); }));

    const dark = matchMedia('(prefers-color-scheme: dark)');
    const setTheme = () => {
      const t = ['light', 'dark'].includes(ui.theme) ? ui.theme : 'auto';
      box.dataset.theme = t === 'auto' ? (dark.matches ? 'dark' : 'light') : t;
      box.querySelectorAll('[data-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.set === t)));
    };
    box.querySelectorAll('[data-set]').forEach((b) => b.addEventListener('click', () => { ui.theme = b.dataset.set; save(); setTheme(); }));
    dark.addEventListener('change', setTheme, { signal });

    setTheme();
    setTab(['watch', 'ai', 'more'].includes(ui.tab) ? ui.tab : 'watch');
    window.addEventListener('resize', place, { signal });
    // Высота задана в panel.css и от содержимого не зависит; следим на случай, если ее ограничит экран
    const ro = new ResizeObserver(place);
    ro.observe(box);
    signal.addEventListener('abort', () => ro.disconnect());
  }

  // Панель лежит в самой странице, и ее скрипт может «нажать» любую кнопку. Самим click и change
  // верить нельзя, даже с isTrusted: checkbox.click() из скрипта дает «настоящий» change, а щелчок
  // пользователя по чужой подписи <label for="ch-solve"> – «настоящий» click. Нажатие мыши или
  // клавиши скрипту не подделать – ждем его на самой кнопке или строке с галочкой.
  let pressed = null;
  if (isTop) for (const type of ['pointerdown', 'mousedown', 'keydown']) {
    window.addEventListener(type, (e) => {
      if (e.isTrusted && (type !== 'keydown' || e.key === 'Enter' || e.key === ' ')) pressed = e.target;
    }, true);
  }
  const onUser = (el, type, fn) => {
    const area = el.closest('label') || el;
    el.addEventListener(type, (e) => {
      const real = e.isTrusted && area.contains(pressed);
      pressed = null;
      if (real) fn(e);
    });
  };

  function injectPanel() {
    if (!isTop || !alive()) return;
    const existing = document.getElementById('ch-helper-panel');
    if (existing) {
      if (existing.dataset.instance === INSTANCE) return;
      existing.remove(); // панель от старой (мертвой) копии скрипта – заменяем
    }

    panel = document.createElement('div');
    panel.id = 'ch-helper-panel';
    panel.dataset.instance = INSTANCE;
    // Одни и те же кнопки на вкладках «Курс» и «ИИ», обновляет их renderCourse()
    const todoRow = `<div class="ch-row ch-duo ch-todo" hidden>
            <button type="button" class="ch-btn" data-todo="prev">← Непройденный</button>
            <button type="button" class="ch-btn" data-todo="next"></button>
          </div>`;
    panel.innerHTML = `
      <div class="ch-head" title="Перетащи, чтобы передвинуть. Двойной клик вернет место и размер">
        <span class="ch-title">Study Helper for Coursera</span><span class="ch-ver">${chrome.runtime.getManifest().version}</span>
        <button class="ch-icon" id="ch-min" type="button" title="Свернуть (Alt+H)" aria-label="Свернуть">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 7h10"/></svg>
        </button>
      </div>
      <div class="ch-seg ch-tabs" role="tablist">
        <button type="button" role="tab" data-tab="watch">Курс</button>
        <button type="button" role="tab" data-tab="ai">ИИ</button>
        <button type="button" role="tab" data-tab="more">Еще</button>
      </div>
      <div class="ch-egg" hidden>
        <div>
          <p>Ты сам, без авто-скипа, нажал 5 раз на номер версии. Это самое самостоятельное, что здесь кто-либо делал.</p>
          <a class="ch-link" href="https://tenor.com/view/chimp-ak47-gif-24574916" target="_blank" rel="noopener noreferrer">Фото автора за работой</a>
        </div>
        <button class="ch-icon" id="ch-egg-close" type="button" title="Закрыть" aria-label="Закрыть">×</button>
      </div>
      <div class="ch-body">
        <div class="ch-pane" data-pane="watch">
          <label class="ch-switch" title="Сам проматывает видео, отмечает чтения и идет дальше">
            <span>Авто-скип видео и чтений</span><input type="checkbox" id="ch-autoskip">
          </label>
          <label class="ch-switch" title="Видео смотришь сам, а когда оно закончится, расширение нажмет «Продолжить»">
            <span>После видео жать «Продолжить»</span><input type="checkbox" id="ch-autonext">
          </label>
          <button id="ch-skip" type="button" class="ch-btn ch-main" title="Проматывает видео или отмечает чтение, ждет галочку и открывает следующий пункт. Второе нажатие – уйти, не дожидаясь">Скип и дальше</button>
          <button id="ch-close" type="button" class="ch-btn" title="Закрывает курс, и сразу в окнах нажимает «Пометить как выполненное» и запускает лабы (галочка + «Запустить приложение»)">Закрыть курс целиком</button>
          <div>
            <div class="ch-label">Смотреть в нескольких окнах на 3×</div>
            <div class="ch-row">
              <input id="ch-run-n" type="number" min="1" max="6" value="3" title="Сколько окон" aria-label="Сколько окон">
              <button id="ch-run" type="button" class="ch-btn ch-grow" title="Открывает непройденное в нескольких окнах: чтения отмечает кнопкой «Пометить как выполненное», видео смотрит на 3× без перемотки">Запустить</button>
              <button id="ch-run-stop" type="button" class="ch-btn" title="Остановить прогон: закрыть его окна и прекратить запросы">Стоп</button>
            </div>
          </div>
          <div class="ch-card ch-fill" id="ch-course">
            <div class="ch-course-name" id="ch-course-name"></div>
            <div class="ch-hint" id="ch-course-item"></div>
            <div class="ch-bar" id="ch-course-bar" hidden><i></i></div>
            <div class="ch-hint" id="ch-course-done"></div>
            ${todoRow}
          </div>
        </div>
        <div class="ch-pane" data-pane="ai">
          <div class="ch-row ch-duo">
            <button id="ch-solve" type="button" class="ch-btn ch-main" title="ИИ отмечает ответы на странице. Тест не отправляет: проверь ответы и нажми «Отправить тест»">Решить тест</button>
            <button id="ch-write" type="button" class="ch-btn ch-main" title="ИИ пишет текст в поле ответа. Работу не отправляет: проверь текст и нажми «Отправить ответ»">Написать ответ</button>
          </div>
          <div class="ch-row ch-duo ch-send">
            <button id="ch-send-quiz" type="button" class="ch-btn" title="Проверяет, что на все вопросы есть ответ, ставит за тебя галочку под тестом (кодекс чести Coursera) и отправляет тест. Попытки могут быть ограничены: сначала проверь ответы">Отправить тест</button>
            <button id="ch-send-work" type="button" class="ch-btn" title="Проверяет, что поля заполнены, ставит за тебя галочку, если она есть, и отправляет работу. В диалоге (Dialogue) отправляет сообщение. Сначала прочитай текст">Отправить ответ</button>
          </div>
          <div>
            <div class="ch-label">Уровень ИИ</div>
            <div class="ch-seg" id="ch-levels">${LEVELS.map((l, i) => `<button type="button" data-level="${i}" title="${l.hint}">${l.name}</button>`).join('')}</div>
            <div class="ch-hint" id="ch-level" style="margin-top:4px;"></div>
          </div>
          <label class="ch-switch" title="К каждому вопросу ИИ прикладывается скриншот видимой части вкладки">
            <span>ИИ видит экран (скриншот)</span><input type="checkbox" id="ch-vision">
          </label>
          <label class="ch-switch" title="Во взаимных проверках сам выбирает высший балл, не оценивая работу. Влияет на оценки других студентов. Рецензию отправляешь сам"><span>Рецензии: авто макс. баллы</span><input type="checkbox" id="ch-maxpts"></label>
          <button id="ch-keys" type="button" class="ch-btn" title="Открывает страницу настроек: ключи API, согласие на отправку данных и мастер-пароль">API-ключи</button>
          <div class="ch-fill">
            <div class="ch-row ch-label">
              <span class="ch-grow" id="ch-answer-label"></span>
              <button id="ch-answer-copy" type="button" class="ch-link" hidden>Копировать</button>
              <button id="ch-answer-toggle" type="button" class="ch-link" hidden></button>
            </div>
            <div class="ch-card" id="ch-answer-sum">
              <div class="ch-course-name" id="ch-answer-title"></div>
              <div class="ch-hint" id="ch-answer-count"></div>
              <div class="ch-hint" id="ch-answer-hint"></div>
            </div>
            <textarea id="ch-answer" readonly aria-label="Ответ ИИ" hidden></textarea>
          </div>
          ${todoRow}
        </div>
        <div class="ch-pane" data-pane="more">
          <div>
            <div class="ch-label">Тема</div>
            <div class="ch-seg" id="ch-themes">
              <button type="button" data-set="auto">Авто</button><button type="button" data-set="light">Светлая</button><button type="button" data-set="dark">Темная</button>
            </div>
          </div>
          <div>
            <div class="ch-label">Язык</div>
            <div class="ch-seg" id="ch-langs">
              <button type="button" data-lang="auto" title="Как в браузере">Авто</button><button type="button" data-lang="ru">Русский</button><button type="button" data-lang="en" title="English (US)">English</button>
            </div>
          </div>
          <div class="ch-row"><span class="ch-hint ch-grow">Место и размер панели</span><button id="ch-ui-reset" type="button" class="ch-link" title="Возвращает панель на исходное место и к исходному размеру. То же делает двойной клик по заголовку">Вернуть</button></div>
          <div class="ch-row"><span class="ch-hint ch-grow" id="ch-mem">Память: …</span><button id="ch-mem-open" type="button" class="ch-link" title="Открывает страницу со всеми запомненными ответами. Там же экспорт, резервная копия и очистка">Показать</button></div>
          <label class="ch-switch" title="На «Легком» и «Обычном»: через 7 секунд без ответа тот же вопрос уходит и следующей модели Gemini. Так быстрее, но один вопрос может потратить лимит или деньги за несколько запросов">
            <span>Второй запрос, если Gemini молчит</span><input type="checkbox" id="ch-hedge">
          </label>
          <div class="ch-fill">
            <label class="ch-switch" title="Для отладки. Хранится только до перезагрузки страницы">
              <span id="ch-log-title">Журнал запросов</span><input type="checkbox" id="ch-log-on">
            </label>
            <div class="ch-log" id="ch-log"></div>
            <div class="ch-card" id="ch-tips">
              <div>Alt+H сворачивает и возвращает панель</div>
              <div>Панель можно двигать за заголовок и растягивать за края</div>
              <div>Наведи курсор на кнопку – появится пояснение</div>
            </div>
          </div>
        </div>
      </div>
      <div class="ch-foot">
        <div id="ch-status" role="status">Готов к работе</div>
        <div id="ch-status-read" style="display:none;"></div>
      </div>
      <div class="ch-by">trapov01</div>
      ${['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(d => `<div class="ch-size" data-dir="${d}"></div>`).join('')}
      <button class="ch-bubble" type="button" title="Study Helper for Coursera: открыть (Alt+H)" aria-label="Открыть Study Helper for Coursera">SH</button>
    `;
    document.body.appendChild(panel);
    setupWindow();

    // Ищем только внутри панели: элемент с таким же id могла заранее создать сама страница
    const $ = (sel) => panel.querySelector(sel);
    const toggles = [];
    const toggle = (id, name, changed) => {
      const box = $('#' + id);
      toggles.push([box, name]);
      // Меняем свое значение, а не читаем его с галочки: ее страница могла переставить
      onUser(box, 'change', () => { setOption(name, !settings[name]); renderSettings(); changed(settings[name]); });
    };
    toggle('ch-autoskip', 'autoskip', (on) => {
      if (!on) delete document.documentElement.dataset.chSpeed;
      setStatus(on ? tr('Авто-скип включен') : tr('Авто-скип выключен'));
    });
    toggle('ch-autonext', 'autonext', (on) => {
      setStatus(on ? tr('После видео сам нажму «Продолжить».') : tr('После видео остаюсь на странице.'));
    });
    toggle('ch-vision', 'vision', (on) => {
      setStatus(on ? tr('Теперь нажми значок расширения рядом с адресной строкой – это разрешит скриншоты на этой вкладке.') : tr('Скриншоты выключены – ИИ видит только текст.'));
    });
    onUser($('#ch-run'), 'click', () => startCourseRun());
    onUser($('#ch-run-stop'), 'click', () => {
      clearInterval(runWatch);
      const api = parBusy; // прямые запросы тоже прерываем, итог напишет apiParallelRun()
      runStopped = stoppedByUser = true;
      stopSeq++;
      parStop?.abort('user');
      sayReadings('');
      runEnd?.();
      chrome.runtime.sendMessage({ type: 'CH_RUN_STOP' }, () => {
        skipSuspended = false;   // прогон окончен – автоскип снова при деле
        if (!api) setStatus(tr('Окна прогона закрыты, автоскип снова включен.'));
      });
    });
    onUser($('#ch-close'), 'click', async () => {
      if (parBusy || closing) return;
      closing = true; runStopped = false; stoppedByUser = false;
      try {
        // Кнопка «Пометить как выполненное» на открытой странице – жмем ее сразу
        const here = findMarkComplete();
        if (here && !isBlocked(here) && tickState() !== 'yes') here.click();
        // Плагины-чтения и лабы засчитываются только своими кнопками. Окна для них открываем сразу,
        // рядом с видео: раньше очередь доходила до них лишь через несколько минут.
        const plugins = startCourseRun({ readingsOnly: true, types: ['ungradedWidget', 'ungradedLti'], say: sayReadings });
        await apiParallelRun();
        await plugins;
        // Что осталось без галочки и имеет такую кнопку, добираем вторым проходом
        if (!runStopped) await startCourseRun({ readingsOnly: true, note: said.status });
      } finally { closing = false; if (!stoppedByUser) notifyDone(); }
    });

    toggle('ch-hedge', 'hedge', (on) => {
      setStatus(on ? tr('Если Gemini молчит 7 секунд, спрошу еще одну модель.') : tr('Жду ответа одной модели. Следующую спрошу, только если эта не ответит.'));
    });
    toggle('ch-log-on', 'log', (on) => {
      if (!on) uiLog.length = 0;
      renderLog();
    });
    const logBox = $('#ch-log');
    // Клик по строке разворачивает ответ сервера
    logBox.addEventListener('click', (ev) => {
      const row = ev.target.closest('[data-li]');
      const resp = row && row.querySelector('[data-resp]');
      if (resp) resp.style.display = resp.style.display === 'none' ? 'block' : 'none';
    });

    onUser($('#ch-skip'), 'click', () => skipAndNext());

    const maxBox = $('#ch-maxpts');
    toggle('ch-maxpts', 'maxpts', (on) => {
      if (on) { const n = pickMaxPoints(); setStatus(tr`Авто макс. баллы включены${n ? tr`: отмечено ${n}` : ''}.`); }
      else setStatus(tr('Авто макс. баллы выключены.'));
    });
    const maxTimer = setInterval(() => {
      // Панель заменена новой, у той свой таймер
      if (!maxBox.isConnected) return clearInterval(maxTimer);
      if (!settings.maxpts) return;
      const n = pickMaxPoints();
      if (n) setStatus(tr`Рецензия: отмечено максимум баллов в ${n} критериях. Проверь и отправь сам.`);
    }, 1500);

    const solveBtn = $('#ch-solve');
    const writeBtn = $('#ch-write');
    statusEl = $('#ch-status');
    levelEl = $('#ch-level');

    const renderLevel = () => {
      const L = LEVELS[settings.level];
      levelEl.textContent = tr(L.hint);
      panel.querySelectorAll('[data-level]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.level) === settings.level)));
    };
    const setLevel = (n) => {
      setOption('level', n);
      renderLevel();
      setStatus(tr`Уровень ИИ: ${tr(LEVELS[n].name)}`);
    };
    renderSettings = () => {
      toggles.forEach(([box, name]) => { box.checked = settings[name]; });
      renderLevel();
      renderLog();
    };
    renderSettings();

    onUser($('#ch-keys'), 'click', () => {
      if (!alive()) return setStatus(tr(DEAD_MSG));
      chrome.runtime.sendMessage({ type: 'CH_OPEN_OPTIONS' }, () => void chrome.runtime.lastError);
    });

    const langBtns = panel.querySelectorAll('[data-lang]');
    langBtns.forEach((b) => onUser(b, 'click', () => {
      if (!alive()) return setStatus(tr(DEAD_MSG));
      Lang.set(b.dataset.lang);
      setStatus(tr('Язык панели изменен'));
    }));

    const memEl = $('#ch-mem');
    const renderMem = async () => {
      const mem = await memLoad();
      const vals = Object.values(mem);
      const right = vals.filter(m => m.right).length;
      const wrong = vals.filter(m => !m.right && (m.wrongCombos || []).length).length;
      memEl.textContent = tr`Память: верных ${right}, с ошибками ${wrong}`;
    };
    // setTimeout – память объявлена ниже в файле, ждем конца инициализации
    setTimeout(() => {
      // Переводит панель сейчас и при каждой смене языка
      Lang.watch(panel, () => {
        langBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === Lang.choice())));
        renderLevel();
        renderLog();
        renderCourse();
        renderAnswer();
        renderMem();
      });
      try { chrome.storage.onChanged.addListener((ch) => { if (ch[MEM_KEY] && alive()) renderMem(); }); } catch (_) {}
    }, 0);
    onUser($('#ch-mem-open'), 'click', () => {
      if (!alive()) return setStatus(tr(DEAD_MSG));
      chrome.runtime.sendMessage({ type: 'CH_OPEN_MEMORY' }, () => void chrome.runtime.lastError);
    });

    panel.querySelectorAll('[data-level]').forEach(b => onUser(b, 'click', () => setLevel(Number(b.dataset.level))));

    onUser(solveBtn, 'click', async () => {
      if (solveBtn.disabled) return;
      // Видно, что кнопка нажалась и ИИ думает
      const since = Date.now();
      const tick = () => { showText(solveBtn, tr`:wait: Решаю... ${Math.round((Date.now() - since) / 1000)} с`); };
      solveBtn.disabled = true;
      solveBtn.style.opacity = '0.7';
      tick();
      const timer = setInterval(tick, 1000);
      let found = true;
      try { found = await solveInCurrentDocument(); }
      catch (err) { setStatus(tr('Ошибка: ') + err.message); }
      finally {
        clearInterval(timer);
        solveBtn.disabled = false;
        solveBtn.style.opacity = '';
        solveBtn.textContent = 'Решить тест';
        Lang.apply(solveBtn);
      }
      if (!found) {
        const sent = broadcastToIframes({ type: 'CH_SOLVE_QUIZ' });
        if (!sent) setStatus(tr('Не нашел вопросов на странице. Тест открыт?'));
      }
    });

    const answerArea = $('#ch-answer');
    const copyBtn = $('#ch-answer-copy'), toggleBtn = $('#ch-answer-toggle');
    renderAnswer = () => {
      const put = (id, text) => { $('#' + id).textContent = text; };
      const starting = aiBusy && !!written.next;
      // Ушли на другую страницу – итог прошлой не показываем, вернулись – он снова на месте
      const reports = starting || written.path !== location.pathname ? [] : [...written.from.values()];
      const items = reports.flatMap((r) => r.items), total = reports.reduce((n, r) => n + r.total, 0);
      const inserted = items.filter((i) => i.ok), failed = items.filter((i) => !i.ok && i.text);
      const working = starting || (aiBusy && items.length < total);
      const texts = failed.length ? failed : inserted;
      const open = texts.length > 0 && (written.open ?? failed.length > 0);

      put('ch-answer-label', open && failed.length ? tr('Вставь вручную') : tr('Ответ ИИ'));
      put('ch-answer-title', working ? tr('Пишу ответ…') : !total ? '' : inserted.length === total ? tr('Вставлено на страницу')
        : inserted.length ? tr('Вставлено не все') : tr('Не вставлено'));
      put('ch-answer-count', inserted.length ? tr`Полей: ${inserted.length} из ${total}, слов: ${inserted.reduce((n, i) => n + wordsIn(i.text), 0)}` : '');
      put('ch-answer-hint', working || !total ? tr('Текст появится прямо в поле на странице, а здесь – итог')
        : failed.length ? tr('Текст для остальных полей открой здесь и вставь вручную')
        : !inserted.length ? tr('Причина – внизу панели')
        : inserted.length < total ? tr('ИИ ответил не на все – проверь пустые поля') : tr('Проверь текст перед отправкой'));
      const text = texts.length === 1 ? texts[0].text : texts.map((i) => `▸ ${i.title}\n${i.text}`).join('\n\n');
      if (answerArea.value !== text) answerArea.value = text; // иначе собьется выделение
      answerArea.hidden = copyBtn.hidden = !open;
      $('#ch-answer-sum').hidden = open;
      toggleBtn.hidden = !texts.length;
      toggleBtn.textContent = open ? tr('Скрыть') : tr('Показать текст');
      toggleBtn.onclick = () => { written.open = !open; renderAnswer(); };
    };
    let answerPath = location.pathname;
    const pathTimer = setInterval(() => {
      if (!answerArea.isConnected) return clearInterval(pathTimer);
      if (answerPath !== location.pathname) { answerPath = location.pathname; renderAnswer(); }
    }, 1000);
    onUser(copyBtn, 'click', async () => {
      try { await navigator.clipboard.writeText(answerArea.value); }
      catch (_) { answerArea.select(); document.execCommand('copy'); }
      setStatus(tr('Ответ скопирован – вставь в поле Ctrl+V.'));
    });

    // Пока ИИ пишет – кнопка занята (раньше повторные нажатия запускали несколько записей сразу)
    let writeTimer = null, writeStarted = 0;
    writeBusy = (on) => {
      aiBusy = on;
      clearInterval(writeTimer);
      writeBtn.disabled = on;
      writeBtn.style.opacity = on ? '0.7' : '';
      writeBtn.style.cursor = on ? 'wait' : '';
      renderAnswer();
      if (!on) { writeBtn.textContent = 'Написать ответ'; Lang.apply(writeBtn); return; }
      writeStarted = Date.now();
      const tick = () => { showText(writeBtn, tr`:wait: Пишу... ${Math.round((Date.now() - writeStarted) / 1000)} с`); };
      tick();
      writeTimer = setInterval(tick, 1000);
    };

    onUser(writeBtn, 'click', async () => {
      if (writeBtn.disabled) return;
      written.next = location.pathname;
      writeBusy(true);
      let found = false;
      try { found = focusedIframe ? false : await writeInCurrentDocument(); }
      catch (err) { setStatus(tr('Ошибка: ') + err.message); found = true; }
      // Поля во встроенных фреймах заполняем всегда: на странице может быть
      // «Project Title» сверху, а редактор ответа – в iframe.
      iframeWriters = 0;
      broadcastToIframes({ type: 'CH_WRITE_TEXT' });
      if (found) { await sleep(1500); if (!iframeWriters) writeBusy(false); return; }
      // Поля нет в самой странице – ищем во встроенных фреймах (задание может быть в iframe)
      await sleep(1500);
      if (!iframeWriters) {
        writeBusy(false);
        setStatus(tr('Не нашел поле для ответа. Кликни в поле ввода и нажми еще раз.'));
      }
      // иначе кнопку освободит сообщение CH_WRITE_DONE от фрейма
      setTimeout(() => { if (iframeWriters) { iframeWriters = 0; writeBusy(false); } }, 330000);
    });

    // Отправка – только по нажатию пользователя, сама панель ее не запускает
    const sendBtns = [$('#ch-send-quiz'), $('#ch-send-work')];
    sendBtns.forEach((b) => onUser(b, 'click', async () => {
      if (b.disabled) return;
      if (aiBusy || solveBtn.disabled) return setStatus(tr('Подожди, пока ИИ закончит.'));
      const lock = (on) => sendBtns.forEach((x) => { x.disabled = on; x.style.opacity = on ? '0.7' : ''; });
      lock(true);
      try {
        submitSeen = false;
        if (await submitWork()) return;
        broadcastToIframes({ type: 'CH_SUBMIT' });
        await sleep(1500);
        if (!submitSeen) setStatus(tr('Не нашел кнопку отправки. Тест или задание открыты?') + ' ' + submitHint());
      } catch (err) { setStatus(tr('Ошибка: ') + err.message); }
      finally { lock(false); }
    }));
  }

  function broadcastToIframes(msg) {
    if (!document.querySelector('iframe')) return false;
    relay('frames', msg);
    return true;
  }

  // ---------- Запросы самой Coursera ----------
  // Снифер (speed.js, мир страницы) шлет сюда адрес, статус и служебные заголовки запросов.
  // Старые записи в хранилище, больше не нужны
  try { chrome.storage.local.remove(['ch_video_tpl_v1', 'ch_headers_v1']).catch(() => {}); } catch (_) {}

  // Заголовки настоящих запросов Coursera. Без X-Coursera-Application / X-Requested-With /
  // пары CSRF2 сервер отвечает 200, но прогресс не засчитывает – это и была причина.
  // Живут только в памяти этой страницы: снифер работает в ее мире, и подделать их может любой
  // ее скрипт. Токены CSRF сюда не входят, courseraHeaders() берет их из cookie.
  let hdrTpl = null;
  const HDR_WANTED = /^(x-coursera-application|x-coursera-version|x-requested-with|accept-language)$/i;

  window.addEventListener('message', (e) => {
    // Снифер живет в этом же окне; сообщения из других фреймов не принимаем
    if (e.source !== window || e.data?.type !== 'CH_SNIFF_CALL' || !alive()) return;
    const { url, headers, status } = e.data;

    // В панельный журнал – все, что шлет сама Coursera
    uiLogPush({
      t: new Date().toISOString(), own: false,
      method: e.data.method || 'GET', url, status: status ?? '–'
    });

    // Учим заголовки с ЛЮБОГО запроса Coursera, где они есть
    if (headers && typeof headers === 'object') {
      const picked = {};
      for (const [k, v] of Object.entries(headers)) {
        if (HDR_WANTED.test(k) && typeof v === 'string' && v.length <= 200) picked[k] = v;
      }
      if (picked['X-Coursera-Application'] || picked['x-coursera-application']) hdrTpl = picked;
    }
  });

  if (isTop) {
    injectPanel();
    const observer = new MutationObserver(() => {
      if (!alive()) { observer.disconnect(); return; }
      const p = document.getElementById('ch-helper-panel');
      if (!p || p.dataset.instance !== INSTANCE) injectPanel();
    });
    observer.observe(document.body, { childList: true, subtree: true });

    chrome.runtime.onMessage.addListener((req, _sender, reply) => {
      if (req?.type === 'CH_ASK_TOP') {
        askBackground(req.prompt, req.thinking, req.noImage).then(reply);
        return true;
      }
      if (req?.type === 'CH_SHOT_OK') {
        uiShow();
        setStatus(settings.vision ? tr('Скриншоты на этой вкладке разрешены.') : tr('Скриншоты разрешены, но выключены: поставь галочку «ИИ видит экран».'));
        return;
      }
      if (req?.type !== 'CH_RELAYED' || req.to !== 'top') return;
      const m = req.msg;
      if (m.type === 'CH_STATUS' && statusEl) showStatus(m.msg);
      if (m.type === 'CH_WRITE_START') iframeWriters++;
      if (m.type === 'CH_SUBMIT_SEEN') submitSeen = true;
      if (m.type === 'CH_WRITE_DONE') {
        iframeWriters = Math.max(0, iframeWriters - 1);
        if (!iframeWriters) writeBusy(false);
      }
      if (m.type === 'CH_ANSWER') takeAnswer(m);
      if (m.type === 'CH_SKIP_DONE' && settings.autoskip) markDone();
    });

    setInterval(() => { if (alive()) { autoContinueTick(); renderCourse(true); } }, 1000);

    // Авто-скип: проматываем, а когда элемент засчитан – сами жмем стрелку «дальше».
    // На тестах и заданиях (там нет видео/«Отметить как пройдено») дальше не уходим.
    let doneSince = 0, doneUrl = '';
    const markDone = () => {
      if (doneUrl !== location.href) { doneUrl = location.href; doneSince = Date.now(); }
    };
    // С теста или задания авто-скип не уходит, даже если оно уже сдано: его могли открыть, чтобы
    // пересдать или посмотреть результат. Исключение – сданное, на которое он только что перешел сам.
    const WORK_KINDS = ['quiz', 'exam', 'peer', 'programming', 'assignment-submission'];
    let skipPath = location.pathname, cameBySkip = false;
    const staysHere = () => {
      if (skipPath !== location.pathname) { skipPath = location.pathname; cameBySkip = Date.now() - lastNextAt < 6000; }
      return WORK_KINDS.includes(pageItem()[1]) && !(cameBySkip && tickState() !== 'no' && !findQuestions().length);
    };
    setInterval(() => {
      if (!alive() || parBusy || skipSuspended || aiBusy) return;
      // Окно прогона: видео просто идет на 3×, без перемотки. Обычный автоскип в нем молчит
      // и после конца очереди – иначе он пошел бы по курсу поверх остальных окон.
      if (RUN_MODE) { if (runMine && !runW.finished) runWindowTick(); return; }
      if (!settings.autoskip || staysHere()) return;
      if (runSkip()) markDone();
      broadcastToIframes({ type: 'CH_RUN_SKIP' });
      // дальше – только когда у пункта слева появилась галочка
      if (doneUrl === location.href && Date.now() - doneSince > 2000) {
        const t = tickState();
        if (t === 'yes' || (t === 'unknown' && Date.now() - doneSince > 4000)) {
          doneUrl = '';
          goNext();
        } else if (t === 'no') {
          setStatus(tr('Жду галочку :check: у этого пункта...'));
        }
      }
    }, 2000);
  } else if (window.parent === window.top) {
    chrome.runtime.onMessage.addListener((req) => {
      if (req?.type !== 'CH_RELAYED' || req.to !== 'frames') return;
      const m = req.msg;
      if (m.type === 'CH_RUN_SKIP' && runSkip()) relay('top', { type: 'CH_SKIP_DONE' });
      if (m.type === 'CH_SOLVE_QUIZ') solveInCurrentDocument();
      if (m.type === 'CH_SUBMIT') {
        submitWork(() => relay('top', { type: 'CH_SUBMIT_SEEN' })).catch(err => setStatus(tr('Ошибка: ') + err.message));
      }
      if (m.type === 'CH_WRITE_TEXT') {
        if (!findEditors().length && !document.querySelector('[role="textbox"], [class*="editor" i]')) return; // в этом фрейме поля нет – молчим
        relay('top', { type: 'CH_WRITE_START' });
        writeInCurrentDocument()
          .catch(err => setStatus(tr('Ошибка: ') + err.message))
          .finally(() => relay('top', { type: 'CH_WRITE_DONE' }));
      }
    });
  }

  // ---------- Gemini ----------

  // Скриншот видимой части вкладки. Панель на миг прячем, чтобы она не закрывала вопрос.
  async function captureScreen() {
    // Вкладка не на экране: снимок вышел бы с чужой страницы, а кадры в ней не рисуются
    if (!isTop || !alive() || document.hidden) return null;
    const p = document.getElementById('ch-helper-panel');
    if (p) p.style.visibility = 'hidden';
    try {
      await Promise.race([new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))), sleep(400)]);
      await sleep(60);
      if (document.hidden) return null;
      return await new Promise((resolve) => {
        setTimeout(() => resolve(null), 5000); // снимок завис – спрашиваем без него
        try {
          chrome.runtime.sendMessage({ type: 'CH_CAPTURE' }, (res) => {
            const image = !chrome.runtime.lastError && res?.ok ? res.image : null;
            if (!image) setStatus(tr('Спрашиваю ИИ без скриншота: нажми значок расширения рядом с адресной строкой, чтобы его разрешить.'));
            resolve(image);
          });
        } catch (_) { resolve(null); }
      });
    } finally {
      if (p) p.style.visibility = '';
    }
  }

  async function askBackground(prompt, thinking = 0, noImage = false) {
    const image = settings.vision && !noImage ? await captureScreen() : null;
    return new Promise((resolve) => {
      if (!alive()) return resolve({ ok: false, error: tr(DEAD_MSG) });
      try {
        chrome.runtime.sendMessage({ type: 'GEMINI_ASK', prompt, thinking, level: settings.level, hedge: settings.hedge, image }, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(res || { ok: false, error: tr('Пустой ответ от API') });
        });
      } catch (err) { resolve({ ok: false, error: err.message }); }
    });
  }

  function askGemini(prompt, thinking = 0, noImage = false) {
    if (isTop) return askBackground(prompt, thinking, noImage);
    return new Promise((resolve) => {
      if (!alive()) return resolve({ ok: false, error: tr(DEAD_MSG) });
      setTimeout(() => resolve({ ok: false, error: tr('Таймаут (iframe -> top)') }), 300000);
      try {
        chrome.runtime.sendMessage({ type: 'CH_ASK_FRAME', prompt, thinking, noImage }, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(res || { ok: false, error: tr('Пустой ответ от API') });
        });
      } catch (err) { resolve({ ok: false, error: err.message }); }
    });
  }

  // ---------- Skip ----------

  // В тексте урока бывает своя ссылка «Next steps» или «Продолжить», и ведет она куда угодно.
  // Нажимаем только те, что остаются в курсе.
  const staysInCourse = (el) => el.tagName !== 'A' || (el.origin === location.origin && el.pathname.includes('/learn/'));

  // Кнопка «следующий элемент курса» (стрелка вправо в навигации Coursera)
  function findNextButton() {
    const re = /^(go to )?next( item)?\b|следующ|^далее$|^next$/i;
    const els = Array.from(document.querySelectorAll('button, a[href], [role="button"]'))
      .filter(el => !el.closest('#ch-helper-panel') && el.getClientRects().length > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    const label = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || '').trim();
    return els.find(el => el.matches('[data-testid="next-item"], [data-track-component="item_nav_next"]'))
      || els.find(el => re.test(label(el)) && staysInCourse(el))
      || null;
  }

  let lastNextAt = 0;
  function goNext() {
    if (Date.now() - lastNextAt < 4000) return false;
    lastNextAt = Date.now();
    const btn = findNextButton();
    if (btn) {
      btn.click();
      setStatus(tr(':next: Перешел к следующему элементу'));
      return true;
    }
    // Кнопки нет – жмем клавишу «стрелка вправо»
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
    for (const type of ['keydown', 'keyup']) {
      target.dispatchEvent(new KeyboardEvent(type, { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true }));
    }
    setStatus(tr('Не нашел кнопку «Далее» – нажал стрелку вправо'));
    return false;
  }

  // ---------- «Продолжить» после видео ----------
  // Видео досмотрено обычным образом – нажимаем «Продолжить», а если ее нет, «Далее».
  // В диалогах не нажимаем: там «Продолжить» может означать что угодно, вплоть до оплаты.
  const CONTINUE_RE = /^(continue|продолжить)(\s+(learning|обучение))?$|^(go to )?next( item)?$|^(далее|перейти к следующему( элементу)?|следующий( элемент)?)$/i;
  function findContinueButton() {
    const label = (el) => (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    const list = Array.from(document.querySelectorAll('button, a[href], [role="button"]'))
      .filter(el => !el.closest('#ch-helper-panel, [role="dialog"], header, form') && el.getClientRects().length > 0 && !isBlocked(el) && CONTINUE_RE.test(label(el)) && staysInCourse(el));
    return list.find(el => /^(continue|продолжить)/i.test(label(el))) || list[0] || null;
  }
  const NEXT_TICK_WAIT = 10000; // сколько ждать галочку, прежде чем уйти без нее
  const ended = { path: '', src: '', at: 0, tries: 0 };
  function autoContinueTick() {
    if (RUN_MODE || !settings.autonext || settings.autoskip || skipBusy || skipSuspended || parBusy || aiBusy) return;
    const v = document.querySelector('video');
    if (!v?.ended || pageItem()[1] !== 'lecture' || videoQuizDialog()) { ended.at = 0; ended.tries = 0; return; }
    if (ended.path !== location.pathname) {
      // Страница уже новая, а плеер еще показывает прошлое видео – это не конец нового
      if (ended.path && v.currentSrc === ended.src) return;
      Object.assign(ended, { path: location.pathname, src: v.currentSrc, at: 0, tries: 0 });
    }
    const now = Date.now();
    if (!ended.at) ended.at = now;
    if (ended.tries >= 2 || now - ended.at < 1500 || now - lastNextAt < 4000) return;
    if (tickState() === 'no' && now - ended.at < NEXT_TICK_WAIT) return setStatus(tr('Видео закончилось – жду галочку :check:'));
    ended.tries++;
    const btn = findContinueButton();
    if (!btn) return void goNext();
    lastNextAt = now;
    btn.click();
    setStatus(tr('Видео закончилось – нажал «Продолжить»'));
  }

  // Кнопка «Скип и дальше»: досматривает видео / отмечает ридинг, ждет галочку и жмет стрелку вправо.
  let skipBusy = false, skipForce = false, skipGaveUpUrl = '';
  async function skipAndNext() {
    // В окне прогона «дальше» – это следующее видео из общей очереди
    if (RUN_MODE && !runW.finished) { runLeave(tickState() === 'yes', { skipped: true }); return; }
    if (skipBusy) { skipForce = true; return; }
    if (skipGaveUpUrl === location.href) { skipGaveUpUrl = ''; lastNextAt = 0; goNext(); return; }
    skipBusy = true; skipForce = false;
    const url = location.href;
    try {
      let done = false;
      while (alive() && !skipForce && location.href === url) {
        broadcastToIframes({ type: 'CH_RUN_SKIP' });
        if (runSkip()) { done = true; break; }
        if (!pendingSkip()) break; // ждать нечего (тест, задание) – просто идем дальше
        await sleep(1000);
      }
      if (!alive() || location.href !== url) return;
      if (done && !skipForce) {
        const start = Date.now();
        while (tickState() === 'no' && !skipForce && location.href === url && Date.now() - start < 30000) {
          setStatus(tr('Жду галочку :check: у этого пункта... (нажми «Скип» еще раз – уйду сразу)'));
          await sleep(1000);
        }
        if (location.href !== url) return;
        if (tickState() === 'no' && !skipForce) {
          setStatus(tr('Галочка :check: так и не появилась – не ухожу. Нажми «Скип» еще раз, чтобы уйти все равно.'));
          skipGaveUpUrl = url;
          return;
        }
      }
      lastNextAt = 0;
      goNext();
    } finally { skipBusy = false; }
  }

  // Кнопка блокирована (в т.ч. серая «This action will be available after 30 seconds»)
  const isBlocked = (el) => el.disabled || el.getAttribute('aria-disabled') === 'true'
    || el.classList.contains('cds-button-disabled');

  function findMarkComplete() {
    const btn = document.querySelector('[data-testid="mark-complete"]');
    if (btn) return btn;
    return Array.from(document.querySelectorAll('button'))
      .find(b => !b.closest('#ch-helper-panel') && /^(mark as completed?|(отметить|пометить) как (пройден|выполнен|прочитан)\S*)$/i.test((b.innerText || '').trim())) || null;
  }

  // Незачетная лаба: галочка «Я соглашаюсь использовать это приложение ответственно» включает
  // кнопку «Запустить приложение», а та отправляет форму LTI в новую вкладку.
  function findLaunch() {
    if (pageItem()[1] !== 'ungradedLti') return null;
    const form = document.querySelector('form input[name="lti_message_type"]')?.form
      || Array.from(document.forms).find(f => f.target === '_blank' && f.method === 'post');
    return form?.querySelector('button[type="submit"], button:not([type])') || null;
  }
  // Галочка именно этой лабы: ближайшая к форме запуска, а не первая на странице. Рядом несколько –
  // берем ту, где речь об ответственном использовании; такой нет – ничего не отмечаем.
  function labConsent(form) {
    for (let n = form; n; n = n.parentElement) {
      const boxes = Array.from(n.querySelectorAll('input[type="checkbox"]'))
        .filter(c => !c.closest('#ch-helper-panel') && c.getClientRects().length > 0 && !c.disabled);
      if (boxes.length === 1) return boxes[0];
      if (boxes.length) return boxes.find(c => /responsibl|ответственн/i.test((c.labels?.[0] || c.parentElement).textContent)) || null;
    }
    return null;
  }
  // При запуске лабы ее сервис может получить ID, имя и email, поэтому без согласия (options.html)
  // не запускаем. null – еще не прочитали; перед самим запуском launchLab() перечитывает.
  let labsOk = null;
  const readLabsOk = async () => { try { labsOk = await Access.agreed(); } catch (_) { labsOk = false; } return labsOk; };
  readLabsOk();
  try { chrome.storage.onChanged.addListener((ch) => { if (ch[Access.CONSENT]) readLabsOk(); }); } catch (_) {}
  const NO_LAB_MSG = 'Лабу не запускаю: нужно согласие на отправку данных. Дай его на вкладке «ИИ» → «API-ключи» или запусти лабу сам.';
  // Coursera засчитывает незачетную лабу за сам запуск. Вкладку, открытую без живого клика,
  // браузер блокирует, поэтому запускаем в невидимом кадре и сразу его убираем.
  let labBusy = false, labUrl = '';
  async function launchLab() {
    if (labBusy) return;
    labBusy = true;
    let frame = null, form = null, target = '';
    try {
      if (!(await readLabsOk())) return setStatus(tr(NO_LAB_MSG));
      const box = labConsent(findLaunch()?.form);
      if (box && !box.checked) box.click();
      const btn = await waitFor(() => { const b = findLaunch(); return b && !isBlocked(b) ? b : null; }, 6000);
      if (!btn) return setStatus(tr('Кнопка «Запустить приложение» не включилась.'));
      if (!(await readLabsOk())) return setStatus(tr(NO_LAB_MSG)); // отозвали, пока ждали кнопку
      form = btn.form; target = form.target;
      frame = document.createElement('iframe');
      frame.name = 'ch-lab-' + Date.now();
      frame.style.cssText = 'position:fixed;left:-3000px;top:0;width:900px;height:600px;border:0;';
      document.body.appendChild(frame);
      form.target = frame.name;
      btn.click();
      setStatus(tr('Запустил приложение – жду галочку :check:'));
      await waitFor(() => tickState() === 'yes', 12000);
    } finally {
      // Возвращаем как было: потом лабу открывают этой же кнопкой уже по-настоящему
      if (form) form.target = target;
      frame?.remove();
      labBusy = false;
    }
  }

  // 'yes' – галочка у текущего пункта есть, 'no' – нет, 'unknown' – меню слева не видно
  // Подпись пункта зависит от языка сайта («selected link, … Completed» / «выбранная ссылка, … Пройденные»),
  // поэтому ищем пункт по id из адреса, а галочку – по ее иконке; подпись – запасной вариант.
  function tickState() {
    const id = location.pathname.match(/\/learn\/[^/]+\/[^/]+\/([^/]+)/)?.[1];
    const a = (id && Array.from(document.querySelectorAll('a[aria-label][href*="/learn/"]'))
      .find(x => x.pathname.split('/').includes(id) && x.querySelector('.outline-single-item-content-wrapper')))
      || document.querySelector('a[aria-label^="selected link"], a[aria-label^="выбранная ссылка"]');
    if (!a) return 'unknown';
    if (a.querySelector('[data-testid="learn-item-success-icon"]')) return 'yes';
    // Отметка – отдельная часть подписи между запятыми. Просто искать «выполнен» нельзя: у видео
    // «Выполнение аудита безопасности» это слово стоит в названии, и урок сразу считался пройденным.
    return /,\s*(?:completed|пройден[а-яё]*|выполнен(?:[оаы]|н[а-яё]+)?)\s*(?:,|$)/i.test(a.getAttribute('aria-label') || '') ? 'yes' : 'no';
  }

  // Есть ли на странице то, чего стоит подождать (видео или кнопка отметки)
  const pendingSkip = () => !!(document.querySelector('video') || findMarkComplete() || (labsOk !== false && findLaunch()));

  // true – на этой странице все засчитано, можно уходить дальше
  let markClickedUrl = '';
  // Окно, запущенное параллельным прогоном: гонит свою очередь независимо от галочки.
  // Метку держим и в sessionStorage (она живет только в этой вкладке) – Coursera
  // при редиректе на адрес организации срезает хэш, и окно иначе выпало бы из прогона.
  let RUN_MODE = /(^|[#&])ch-run(&|$)/.test(location.hash)
    || (() => { try { return sessionStorage.getItem('ch_run') === '1'; } catch (_) { return false; } })();
  if (RUN_MODE) { try { sessionStorage.setItem('ch_run', '1'); } catch (_) {} }
  // Но одной метки мало: ссылку с #ch-run может открыть любой сайт. Пока background.js не
  // подтвердил, что вкладку открыл прогон, ничего не нажимаем.
  let runMine = false;
  if (isTop && RUN_MODE) chrome.runtime.sendMessage({ type: 'CH_RUN_STATE' }, (s) => {
    if (chrome.runtime.lastError || !s) return; // свою вкладку подтвердит опрос сторожа
    runMine = !!s.mine;
    if (!runMine) { RUN_MODE = false; try { sessionStorage.removeItem('ch_run'); } catch (_) {} }
  });
  let apiFiredUrl = '', waitUrl = '';
  let waitStart = 0;
  // Сколько ждать, пока Coursera сама засчитает элемент без видео и кнопки
  const OPEN_WAIT_S = 15;
  // Вопрос посреди видео (окно «Question» с Submit/Skip): решаем ИИ, жмем Submit → Continue
  const videoQuizDialog = () => document.querySelector('.rc-VideoQuizQuestionArea')?.closest('[role="dialog"]') || null;
  const dialogBtn = (re) => {
    const d = videoQuizDialog();
    return d ? [...d.querySelectorAll('button')].find(b => re.test((b.innerText || '').trim()) && !isBlocked(b)) : null;
  };
  async function waitFor(fn, ms) {
    const start = Date.now();
    for (let r = fn(); Date.now() - start < ms; r = fn()) { if (r) return r; await sleep(250); }
    return fn();
  }
  // После выбора ответа: Submit, запоминаем результат, Continue (при ошибке – «Try again», если есть)
  async function finishVideoQuiz() {
    const sub = await waitFor(() => dialogBtn(/^(submit|отправить|проверить)$/i), 3000);
    if (!sub) { setStatus(tr('Ответ выбран, но кнопка Submit не нажимается.')); return 'nosubmit'; }
    sub.click();
    const next = await waitFor(() => dialogBtn(/^(continue|продолжить|try again|retry|повторить|попробовать снова)$/i), 6000);
    await scanResults().catch(() => {});
    const area = document.querySelector('.rc-VideoQuizQuestionArea');
    const fb = area ? feedbackIn(area) : { wrong: false, right: false };
    const retry = dialogBtn(/^(try again|retry|повторить|попробовать снова)$/i);
    if (fb.wrong && retry) { retry.click(); setStatus(tr('Ответ в видео неверный – пробую другой вариант.')); return 'retry'; }
    const cont = dialogBtn(/^(continue|продолжить)$/i) || next;
    if (cont) cont.click();
    setStatus(fb.wrong ? tr('Вопрос в видео: неверно, запомнил. Видео продолжается.') : tr('Вопрос в видео решен, видео продолжается.'));
    return 'done';
  }
  let videoQuizBusy = false;
  async function autoVideoQuiz() {
    if (videoQuizBusy) return;
    videoQuizBusy = true;
    try {
      for (let attempt = 0; attempt < 3 && videoQuizDialog() && alive(); attempt++) {
        setStatus(tr('Вопрос в видео – решаю через ИИ...'));
        await solveInCurrentDocument().catch(() => {});
        await sleep(1500);
      }
      const skip = dialogBtn(/^(skip|пропустить)$/i);
      if (videoQuizDialog() && skip) { skip.click(); setStatus(tr('Не смог решить вопрос в видео – пропустил (Skip).')); }
    } finally { videoQuizBusy = false; }
  }


  // ---------- Журнал запросов прямо в панели ----------
  // Сюда стекается и то, что шлет расширение, и то, что шлет сама Coursera
  // (ее запросы ловит снифер в speed.js и присылает сюда через postMessage).
  // Клик по строке разворачивает ответ сервера – сразу видно, почему урок не закрылся.
  // logOpen, uiLog и esc объявлены в самом верху файла: injectPanel() зовет
  // renderLog(), а слушатель CH_SNIFF_CALL – uiLogPush(), и оба срабатывают
  // раньше этого места. let/const не поднимаются, так что объявление здесь
  // роняло всю панель на ReferenceError.
  function uiLogPush(e) {
    if (!settings.log) return;
    uiLog.push(e);
    if (uiLog.length > 150) uiLog.shift();
    renderLog();
  }
  function logColor(st) {
    const n = Number(st);
    if (!Number.isFinite(n)) return '#f38ba8';
    if (n >= 200 && n < 300) return '#a6e3a1';
    if (n >= 400) return '#f38ba8';
    return '#f9e2af';
  }
  // ---------- Карточка на вкладке «Курс» и кнопки «Непройденный» на «Курсе» и «ИИ» ----------
  function renderCourse(load = false) {
    const card = document.getElementById('ch-course');
    if (!card || !courseOpen || !alive()) return;
    const put = (id, text) => { const el = document.getElementById(id); if (el.textContent !== text) el.textContent = text; };
    const [, slug, kind, id] = location.pathname.match(/\/learn\/([^/]+)(?:\/([^/]+)\/([^/]+))?/) || [];
    const same = !!slug && course.slug === slug;
    const item = same && id ? course.items?.find((it) => it.id === id) : null;
    const isItem = !!item || Object.hasOwn(ITEM_KINDS, kind || '');
    const tick = isItem ? tickState() : 'unknown';
    put('ch-course-name', !slug ? tr('Прогресс курса') : isItem ? item?.name || document.title.split('|')[0].trim() : tr('Прогресс курса'));
    put('ch-course-item', !slug ? tr('Открой курс – здесь будет видно, сколько пройдено') : !isItem ? tr('Открой урок, чтобы начать')
      : tr(ITEM_KINDS[kind] || 'Задание') + (tick === 'yes' ? tr(' · пройдено') : tick === 'no' ? tr(' · еще не пройдено') : ''));

    // Галочка появилась – помним ее сами: ответ сервера обновится позже
    if (item && tick === 'yes') course.done?.add(id);
    const total = same && course.done ? course.items.length : 0;
    const done = total ? course.items.filter((it) => course.done.has(it.id)).length : 0;
    const bar = document.getElementById('ch-course-bar');
    bar.hidden = !total;
    const width = total ? `${(done / total * 100).toFixed(1)}%` : '0%';
    if (bar.firstElementChild.style.width !== width) bar.firstElementChild.style.width = width;
    // Округляем вниз: 100% – только когда пройдено все
    put('ch-course-done', total ? tr`Пройдено ${done} из ${total} (${Math.floor(done / total * 100)}%)` : '');

    // Ближайшие непройденные до и после открытого урока; закрытые Coursera пропускаем
    const here = item ? course.items.indexOf(item) : -1;
    const todo = (it) => it !== item && !it.isLocked && !course.done.has(it.id);
    const prev = total ? course.items.slice(0, Math.max(here, 0)).findLast(todo) : null;
    const next = total ? course.items.slice(here + 1).find(todo) : null;
    const aim = (dir, it, text, hidden = false) => panel.querySelectorAll(`[data-todo="${dir}"]`).forEach((btn) => {
      btn.disabled = !it;
      btn.hidden = hidden;
      if (btn.textContent !== text) btn.textContent = text;
      const title = it ? it.name || '' : tr('В эту сторону непройденных нет');
      if (btn.title !== title) btn.title = title;
      btn.onclick = it ? () => openItem(slug, it) : null;
    });
    aim('prev', prev, tr('← Непройденный'), !item); // вне урока есть только «первый непройденный»
    aim('next', next, item ? tr('Непройденный →') : tr('К первому непройденному'));
    panel.querySelectorAll('.ch-todo').forEach((row) => { row.hidden = !prev && !next; });
    if (slug && load) loadCourse(slug, `${slug}|${id || ''}|${tick === 'yes'}|${skipSuspended}`).catch(() => {});
  }
  // Адрес страницы по типу урока. Чего здесь нет, открываем через /item/ – тип подставит сама Coursera.
  const ITEM_PATHS = {
    lecture: 'lecture', supplement: 'supplement', ungradedWidget: 'ungradedWidget', ungradedLti: 'ungradedLti',
    gradedLti: 'gradedLti', quiz: 'quiz', exam: 'exam', phasedPeer: 'peer', discussionPrompt: 'discussionPrompt',
    gradedProgramming: 'programming', ungradedLab: 'ungradedLab', staffGraded: 'assignment-submission', ungradedAssignment: 'assignment-submission'
  };
  function openItem(slug, it) {
    if (aiBusy || parBusy || closing || document.getElementById('ch-solve')?.disabled) return setStatus(tr('Подожди: переход прервет то, что сейчас выполняется.'));
    // Есть ссылка в меню курса – нажимаем ее: адрес точно верный, и страница не перезагружается
    const link = Array.from(document.querySelectorAll('a[href*="/learn/"]'))
      .find((a) => !a.closest('#ch-helper-panel') && a.pathname.split('/').slice(3).includes(it.id));
    if (link) return link.click();
    const type = ITEM_PATHS[it.contentSummary?.typeName] || 'item';
    location.assign(`/learn/${slug}/${type}/${it.id}${type === 'item' ? '' : '/' + (it.slug || 'x')}`);
  }
  // Уроки в порядке курса: сервер отдает их списком, а порядок – в модулях и темах.
  // Урок, которого в теме не перечислили, ставим в ее конец.
  function inCourseOrder(d) {
    const linked = (name) => d?.linked?.[name] || [];
    const items = linked('onDemandCourseMaterialItems.v2');
    const by = (list) => new Map(list.map((x) => [x.id, x]));
    const modules = by(linked('onDemandCourseMaterialModules.v1')), lessons = by(linked('onDemandCourseMaterialLessons.v1'));
    const rank = new Map();
    for (const m of d?.elements?.[0]?.moduleIds || []) {
      for (const l of modules.get(m)?.lessonIds || []) {
        for (const e of lessons.get(l)?.elementIds || []) rank.set(e.split('~').pop(), rank.size);
        rank.set('lesson ' + l, rank.size);
      }
    }
    const place = (it) => rank.get(it.id) ?? rank.get('lesson ' + it.lessonId) ?? Infinity;
    return items.map((it, i) => [place(it), i, it]).sort((a, b) => a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]).map((x) => x[2]);
  }

  // Запрашиваем прогресс, только когда что-то изменилось (другой урок, галочка, конец прогона),
  // и не чаще раза в 30 с: за частые запросы Coursera временно блокирует. После отказа ждем 5 минут.
  async function loadCourse(slug, key) {
    if (RUN_MODE || course.busy || course.key === key || Date.now() < course.at) return;
    course.busy = true;
    course.at = Date.now() + 30000;
    try {
      // Закрытые уроки со временем открываются, поэтому, пока они есть, список обновляем
      if (course.slug !== slug || !course.items || course.items.some((it) => it.isLocked)) {
        const r = await fetch(`/api/onDemandCourseMaterials.v2/?q=slug&slug=${encodeURIComponent(slug)}&includes=modules,lessons,items`
          + '&fields=moduleIds,onDemandCourseMaterialModules.v1(lessonIds),onDemandCourseMaterialLessons.v1(elementIds),onDemandCourseMaterialItems.v2(name,slug,contentSummary,isLocked)',
          { credentials: 'include' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        Object.assign(course, { slug, done: course.slug === slug ? course.done : null, id: d?.elements?.[0]?.id, items: inCourseOrder(d) });
      }
      course.userId = course.userId || await courseraUserId();
      if (!course.userId || !course.id) throw new Error('no id');
      const p = await completedItems(course.userId, course.id);
      if (!p.set) throw new Error(`HTTP ${p.status}`);
      course.done = new Set([...(course.done || []), ...p.set]);
      course.key = key;
    } catch (_) {
      course.at = Date.now() + 300000;
    } finally { course.busy = false; }
    renderCourse();
  }

  function renderLog() {
    const title = document.getElementById('ch-log-title');
    if (title) title.textContent = tr`Журнал запросов (${uiLog.length})`;
    const box = document.getElementById('ch-log');
    if (box) box.hidden = !settings.log;
    const tips = document.getElementById('ch-tips');
    if (tips) tips.hidden = settings.log; // подсказки занимают место выключенного журнала
    if (!box || !logOpen || !settings.log) return;
    const rows = uiLog.slice(-60).reverse().map((e, i) => {
      const path = String(e.url || '').replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
      const short = path.length > 58 ? `${path.slice(0, 28)}…${path.slice(-28)}` : path;
      const resp = String(e.resp || '').trim();
      return `<div data-li="${i}" style="border-bottom:1px solid #313244;padding:2px 0;cursor:${resp ? 'pointer' : 'default'};">`
        + `<span style="color:#6c7086;">${String(e.t || '').slice(11, 19)}</span>`
        + `<span style="color:${logColor(e.status)};font-weight:bold;"> ${esc(e.status)}</span>`
        + `<span style="color:#cdd6f4;"> ${esc(e.method)}</span>`
        + `<span style="color:${e.own ? '#89b4fa' : '#9399b2'};"> ${esc(short)}</span>`
        + (resp ? `<div data-resp="${i}" style="display:none;color:#f9e2af;white-space:pre-wrap;word-break:break-all;margin:3px 0 3px 6px;">${esc(resp.slice(0, 600))}</div>` : '')
        + '</div>';
    }).join('');
    box.innerHTML = rows || '<div style="color:#6c7086;">' + tr('пока пусто – сделай скип или открой урок') + '</div>';
  }

  // Собственный лог запросов расширения. Снифер в speed.js их не видит
  // (там другой мир со своим fetch), поэтому пишем сами – вместе с ответом сервера.
  async function logFetch(url, opts) {
    const started = Date.now();
    let res = null, text = '', err = '';
    try {
      res = await fetch(url, opts);
      text = await res.clone().text().catch(() => '');
    } catch (e) { err = e.message; }
    const entry = {
      t: new Date().toISOString(),
      ms: Date.now() - started,
      method: opts?.method || 'GET',
      url,
      status: res ? res.status : 'ERR',
      resp: (text || '').slice(0, 1500),
      error: err || undefined
    };
    uiLogPush({ ...entry, own: true, resp: entry.error || entry.resp });
    if (res) return res;
    throw new Error(err || 'fetch failed');
  }

  // Полный набор заголовков, как у настоящих запросов Coursera.
  // Берем выученные у сайта, недостающее достаем из cookie прямо сейчас.
  function courseraHeaders() {
    const ck = (re) => { const m = document.cookie.match(re); return m ? decodeURIComponent(m[1]) : ''; };
    // Headers, а не объект: имена, отличающиеся только регистром, иначе ушли бы дважды
    const h = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Accept': '*/*',
      'Accept-Language': 'en',
      'X-Coursera-Application': 'ondemand',
      'X-Requested-With': 'XMLHttpRequest'
    });
    // Выученные у сайта (там же правильная X-Coursera-Version)
    for (const [k, v] of Object.entries(hdrTpl || {})) h.set(k, v);

    // CSRF3 – всегда свежий из cookie
    const csrf3 = ck(/(?:^|;\s*)CSRF3-Token=([^;]+)/);
    if (csrf3) h.set('X-CSRF3-Token', csrf3);
    // CSRF2 – имя куки и ее значение
    const m2 = document.cookie.match(/(?:^|;\s*)(csrf2_token_[A-Za-z0-9]+)=([^;]+)/);
    if (m2) { h.set('X-CSRF2-Cookie', m2[1]); h.set('X-CSRF2-Token', decodeURIComponent(m2[2])); }
    // Обычный CSRF-токен
    const csrf1 = ck(/(?:^|;\s*)csrftoken=([^;]+)/) || ck(/(?:^|;\s*)CSRF-Token=([^;]+)/);
    if (csrf1) h.set('X-CSRFToken', csrf1);
    // Версия сборки – если не выучили, достаем из HTML страницы
    if (!h.has('X-Coursera-Version')) {
      const v = document.documentElement.innerHTML.match(/[a-f0-9]{40}/)?.[0];
      if (v) h.set('X-Coursera-Version', v);
    }
    return h;
  }

  // ---------- Как Coursera на самом деле засчитывает видео ----------
  // Подсмотрено в запросах ее же плеера:
  //   POST .../lecture/videoEvents/play                                   → 200
  //   PUT  /api/onDemandVideoProgresses.v1/{uid}~{cid}~{vid}
  //        {"viewedUpTo":<мс>,"videoProgressId":"<тот же id>"}            → 204
  //   POST .../lecture/videoEvents/ended                                 → 200
  // viewedUpTo – это ТОЧКА ВОЗОБНОВЛЕНИЯ, а не мера просмотра: плеер пишет ее
  // на отметках 25/50/75%, а после 90% обнуляет. Записывать туда длину бесполезно.


  async function courseraUserId() {
    for (const url of ['/api/adminUserPermissions.v1?q=my', '/api/memberships.v1?q=me&fields=userId']) {
      try {
        const d = await (await fetch(url, { credentials: 'include' })).json();
        const cand = d?.elements?.[0]?.userId ?? d?.elements?.[0]?.id;
        if (/^\d+$/.test(String(cand))) return Number(cand);
      } catch (_) {}
    }
    const m = document.documentElement.innerHTML.match(/"userId"\s*:\s*"?(\d{5,})/);
    return m ? Number(m[1]) : null;
  }


  function runSkip() {
    if (videoQuizDialog()) { autoVideoQuiz(); return false; }
    const video = document.querySelector('video');
    if (video) {
      if (tickState() === 'yes') {
        delete document.documentElement.dataset.chSpeed;
        if (!video.ended) video.pause();
        setStatus(tr('Галочка есть – иду дальше'));
        return true;
      }
      // Автоскип: без ускорения и без API – запускаем видео без звука
      // и проматываем в самый конец, дальше уходим по галочке.
      delete document.documentElement.dataset.chSpeed;
      const dur = video.duration;
      if (!dur || isNaN(dur)) { video.play().catch(() => {}); setStatus(tr('Жду загрузки видео...')); return false; }
      video.muted = true;
      if (video.paused && !video.ended) video.play().catch(() => {});
      if (video.currentTime < dur - 0.5) {
        video.currentTime = Math.max(0, dur - 0.3);
        video.dispatchEvent(new Event('timeupdate'));
        setStatus(tr('Видео промотано...'));
        return false;
      }
      setStatus(tr('Видео промотано до конца – жду галочку :check:'));
      return true;
    }

    // Кнопка остается на странице и после отметки, поэтому сначала смотрим на галочку
    const btn = findMarkComplete();
    if (btn) {
      if (tickState() === 'yes') { setStatus(tr('Уже отмечено – иду дальше')); return true; }
      if (isBlocked(btn)) {
        setStatus(tr('Жду, пока «Mark as completed» станет активной...'));
        return false;
      }
      if (markClickedUrl !== location.href) {
        markClickedUrl = location.href;
        btn.click();
        setStatus(tr('Отметил «Mark as completed»'));
        return false;
      }
      return true;
    }

    if (findLaunch()) {
      if (tickState() === 'yes') { setStatus(tr('Уже отмечено – иду дальше')); return true; }
      if (labsOk === false) { setStatus(tr(NO_LAB_MSG)); return false; }
      if (labBusy) return false;
      if (labUrl !== location.href) {
        labUrl = location.href;
        launchLab().catch(err => setStatus(tr('Лаба: ') + err.message));
        return false;
      }
      return true;
    }

    if (video) { setStatus(tr('Видео досмотрено')); return true; }
    if (markClickedUrl === location.href) return true;

    // Остальные типы: плагины, виджеты, незачетные лабы, LTI, ноутбуки.
    // У них нет ни видео, ни кнопки – Coursera засчитывает их самим открытием
    // страницы. Раньше тут стояла проверка на слова video/reading в подписи
    // пункта, из-за чего на таких элементах автоскип висел вечно.
    const tick = tickState();
    if (tick === 'yes') { setStatus(tr('Засчитано – иду дальше')); return true; }
    if (tick === 'unknown') { setStatus(tr('Жду загрузки меню курса...')); return false; }

    if (waitUrl !== location.href) { waitUrl = location.href; waitStart = Date.now(); }
    const waited = Math.round((Date.now() - waitStart) / 1000);
    if (waited < OPEN_WAIT_S) {
      setStatus(tr`Элемент без видео и кнопки – жду зачет от Coursera (${waited}/${OPEN_WAIT_S} сек)`);
      return false;
    }
    setStatus(tr`Этот элемент сам не засчитался за ${OPEN_WAIT_S} сек – иду дальше, вернись к нему вручную`);
    return true;
  }

  // ---------- Окно прогона: обычный просмотр на 3× ----------
  // Видео не проматывается: идет с начала до конца без звука на 3×, в конце ждем
  // галочку и берем следующее из общей очереди (она живет в background.js).
  const RUN_RATE = 3;             // 3× Coursera еще засчитывает, 4× – уже нет
  const RUN_RETRY_RATE = 2;       // не засчитала – один раз пересматриваем медленнее
  const RUN_TICK_WAIT = 30000;    // сколько ждать галочку после конца видео
  // Сторож: видео не двигается – сначала толкаем плеер, потом перезагружаем страницу
  const RUN_NUDGE = 8000;         // стоит столько – пауза/пуск и шаг назад
  const RUN_STALL = 45000;        // толчки не помогли – перезагрузка
  // Урок из адреса: /learn/<курс>/<тип>/<id>/… Окно прогона открывает видео и ридинги
  // «Пометить как выполненное» есть у первых двух, у незачетных лаб – «Запустить приложение»
  const RUN_READINGS = ['supplement', 'ungradedWidget', 'ungradedLti'];
  const pageItem = () => location.pathname.match(/\/learn\/[^/]+\/([^/]+)\/([^/]+)/) || [];
  const lectureId = () => (pageItem()[1] === 'lecture' || RUN_READINGS.includes(pageItem()[1]) ? pageItem()[2] : '');
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const runW = {
    id: RUN_MODE ? lectureId() : '', url: location.pathname, openedAt: Date.now(), rate: RUN_RATE,
    seenAt: 0, tickAt: Date.now(), still: 0, nudgeAt: 0, shown: false, lastT: -1, lastBuf: -1,
    endedAt: 0, awayAt: 0, quizAt: 0, leaving: 0, leaveHow: {}, nextUrl: '', reloading: false, finished: false, playedMs: 0,
    req: `${Date.now()}-${Math.random().toString(36).slice(2)}`, // один запрос к очереди на загрузку страницы
    apiAt: 0, apiDone: false, meta: null, marks: 0, markAt: 0
  };
  // «Пересматриваем на 2×» переживает перезагрузку страницы: метка лежит в sessionStorage окна
  const slowKey = () => 'ch_run_slow_' + runW.id;
  function runSlowDown() {
    runW.rate = RUN_RETRY_RATE;
    try { sessionStorage.setItem(slowKey(), '1'); } catch (_) {}
  }
  if (RUN_MODE) { try { if (sessionStorage.getItem(slowKey())) runW.rate = RUN_RETRY_RATE; } catch (_) {} }

  // Переходим на выданное видео. Плеер мог уже сам на него перейти: тогда адреса отличаются
  // только хэшем, браузер страницу не перезагрузит – перезагружаем сами.
  function runGo() {
    runW.leaving = Date.now();
    if (new URL(runW.nextUrl).pathname === location.pathname) location.reload();
    else location.href = runW.nextUrl;
  }

  // Отдаем результат и просим у очереди следующее видео.
  // how.skipped – ушли по кнопке «Скип», how.again – видео зависло: вернуть его в конец очереди
  function runLeave(ok, how = {}) {
    const W = runW;
    if (W.nextUrl) return runGo(); // видео уже выдано, просто не успели перейти
    W.leaving = Date.now(); W.leaveHow = { ok, ...how };
    try { sessionStorage.removeItem('ch_run_rl_' + W.id); } catch (_) {}
    delete document.documentElement.dataset.chSpeed;
    const v = document.querySelector('video');
    if (v && !v.paused) v.pause();
    setStatus(tr('Беру следующее видео из очереди...'));
    try {
      chrome.runtime.sendMessage({ type: 'CH_RUN_NEXT', item: W.id, req: W.req, ...W.leaveHow }, (r) => {
        if (chrome.runtime.lastError || !r || r.error) {
          return setStatus(tr('Очередь не ответила – попробую еще раз через полминуты.'));
        }
        if (r.url) { W.nextUrl = r.url; return runGo(); }
        W.finished = true;
        try { sessionStorage.removeItem('ch_run'); } catch (_) {}
        setStatus(r.stopped
          ? tr('Прогон остановлен: 5 видео подряд не засчитались. Проверь, что ты вошел и записан на курс.')
          : tr`Очередь пуста, готово ${r.done}/${r.total}. Закрываю это окно...`);
      });
    } catch (err) { setStatus(tr('Очередь: ') + err.message); }
  }

  // Coursera временно блокирует за частые запросы: вместо страницы отдает «too-many-requests».
  // Перезагрузки и следующие уроки только продлят блокировку, поэтому прогон останавливаем.
  const BLOCK_MSG = 'Coursera временно заблокировала: слишком много запросов. Подожди и не обновляй страницу.';
  function blockedPage() {
    if (performance.getEntriesByType('navigation')[0]?.responseStatus === 429) return true;
    const t = document.querySelector('body > pre')?.textContent || '';
    return t.length < 1000 && /"message"\s*:\s*"too-many-requests"/.test(t);
  }
  if (isTop && !RUN_MODE) setTimeout(() => { if (blockedPage()) setStatus(tr(BLOCK_MSG)); }, 1500);
  function runBlocked() {
    runW.finished = true;
    try { sessionStorage.removeItem('ch_run'); } catch (_) {}
    setStatus(tr(BLOCK_MSG));
    runTell('CH_RUN_BLOCKED'); // фон закроет все окна прогона
  }

  const runTell = (type) => { try { chrome.runtime.sendMessage({ type }, () => void chrome.runtime.lastError); } catch (_) {} };

  // Есть ли связь с Coursera: без нее перезагрузка только потеряет страницу
  async function runOnline() {
    if (!navigator.onLine) return false;
    try {
      const c = new AbortController();
      setTimeout(() => c.abort(), 8000);
      const r = await fetch('/robots.txt', { method: 'HEAD', cache: 'no-store', signal: c.signal });
      if (r.status === 429) { runBlocked(); return false; }
      return true;
    } catch (_) { return false; }
  }

  // Толчки не помогли – перезагружаем страницу, но не больше двух раз на одно видео
  async function runReload() {
    const W = runW;
    if (W.reloading) return;
    W.reloading = true;
    const v0 = document.querySelector('video'), t0 = v0 ? v0.currentTime : 0;
    try {
      if (!(await runOnline())) {
        W.still = RUN_NUDGE + 1; // связь вернется – плеер еще получит свои толчки
        return setStatus(tr('Нет связи с Coursera – жду, видео пойдет само.'));
      }
      if (W.leaving) return;
      // Пока проверяли связь, видео могло само пойти – тогда не трогаем
      const v = document.querySelector('video');
      if (v && !v.error && (v !== v0 || v.currentTime > t0 + 1)) {
        W.still = 0; W.lastT = v.currentTime; W.tickAt = Date.now();
        return;
      }
      const key = 'ch_run_rl_' + W.id;
      let n = 0;
      try {
        n = Number(sessionStorage.getItem(key)) || 0;
        sessionStorage.setItem(key, String(n + 1));
      } catch (_) { n = 2; }
      if (n >= 2) return runLeave(false, { again: true });
      W.leaving = Date.now(); W.leaveHow = { ok: false, again: true };
      setStatus(tr('Видео зависло – перезагружаю страницу...'));
      runTell('CH_RUN_FIXED');
      location.reload();
    } finally { W.reloading = false; }
  }

  // Видео идет? Копим время, пока оно стоит. Долгий перерыв между проверками (ноутбук
  // спал, браузер притормозил таймеры скрытого окна) считаем не больше чем за 15 с.
  function runWatchVideo(v, now) {
    const W = runW;
    const buf = v && v.buffered.length ? v.buffered.end(v.buffered.length - 1) : -1;
    // Сравниваем с самым дальним местом: полсекунды, на которые толчок отматывает назад,
    // – не движение, иначе видео, застрявшее в одной точке, толкали бы вечно.
    const t = v ? v.currentTime : 0;
    const alive = v && !v.error && (t > W.lastT + 0.2 || t < W.lastT - 5 || buf > W.lastBuf + 0.2);
    const step = Math.min(now - W.tickAt, 15000);
    W.tickAt = now;
    if (alive) {
      W.still = 0; W.shown = false;
      W.lastT = t < W.lastT - 5 ? t : Math.max(t, W.lastT);
      W.lastBuf = Math.max(buf, W.lastBuf);
      // Крутится намного дольше своей длины (страница все время отматывает) – оставляем его
      W.playedMs += step;
      if (v.duration > 0 && W.playedMs > v.duration * 2000 + 300000) { runLeave(false, { again: true }); return false; }
    } else W.still += step;
    if (alive) return true;

    if (v?.error || W.still > RUN_STALL) { runReload(); return false; }
    if (v && W.still > RUN_NUDGE && now - W.nudgeAt > RUN_NUDGE) {
      W.nudgeAt = now;
      v.pause();
      if (v.duration > 0) v.currentTime = Math.max(0, v.currentTime - 0.5);
      v.play().catch(() => {});
      // Окно свернуто и толчок не помог – просим браузер его развернуть
      if (document.hidden && W.still > RUN_NUDGE * 2 && !W.shown) { W.shown = true; runTell('CH_RUN_SHOW'); }
      setStatus(tr('Видео встало – запускаю снова...'));
      return false;
    }
    return W.still <= RUN_NUDGE;
  }

  // Засчитано ли видео по данным самой Coursera (только чтение) – на случай,
  // когда меню слева свернуто и галочку на странице не увидеть.
  async function runCheckDone() {
    const W = runW;
    if (!W.meta) {
      W.meta = await new Promise((res) => {
        chrome.runtime.sendMessage({ type: 'CH_RUN_STATE' }, (r) => res(chrome.runtime.lastError ? null : r?.meta || null));
      });
    }
    if (!W.meta?.userId) return;
    const done = await completedItems(W.meta.userId, W.meta.courseId);
    if (done.status === 429) return runBlocked();
    if (done.set?.has(W.id)) W.apiDone = true;
  }

  // Прогресс курса: { set } с id пройденных элементов или { status } при отказе
  async function completedItems(userId, courseId) {
    const r = await fetch(`/api/onDemandCoursesProgress.v1/${userId}~${courseId}`, { credentials: 'include' });
    if (!r.ok) return { status: r.status };
    const items = (await r.json())?.elements?.[0]?.items || {};
    return { set: new Set(Object.keys(items).filter(id => items[id]?.progressState === 'Completed')) };
  }

  // Ридинг: ждем, пока кнопка станет активной (Coursera держит ее серой ~30 с), жмем, ждем галочку
  function runReadingTick(now) {
    const W = runW;
    if (now - W.apiAt > 5000 && W.markAt) { W.apiAt = now; runCheckDone().catch(() => {}); }
    const lab = findLaunch();
    if (lab) {
      if (labBusy) return;
      if (labsOk === false) return runLeave(false, { skipped: true });
      if (W.markAt && now - W.markAt < 20000) return setStatus(tr('Запустил приложение – жду галочку :check:'));
      if (W.marks >= 3) return runLeave(false, { skipped: true });
      W.marks++;
      W.markAt = now;
      launchLab().catch(err => setStatus(tr('Лаба: ') + err.message));
      return;
    }
    const btn = findMarkComplete();
    if (!btn) {
      if (now - W.openedAt > 45000) return runLeave(false, { skipped: true });
      return setStatus(tr('Жду кнопку «Пометить как выполненное»...'));
    }
    if (isBlocked(btn)) {
      if (now - W.openedAt > 240000) return runReload();
      return setStatus(tr('Жду, пока кнопка «Пометить как выполненное» станет активной...'));
    }
    if (W.markAt && now - W.markAt < 15000) return setStatus(tr('Отметил – жду галочку :check:'));
    if (W.marks >= 3) return runLeave(false);
    W.marks++;
    W.markAt = now;
    btn.click();
    setStatus(tr('Нажал «Пометить как выполненное»'));
  }

  function runWindowTick() {
    const W = runW, now = Date.now();
    if (W.finished) return;
    if (blockedPage()) return runBlocked();
    if (W.reloading) return;
    if (W.leaving) { if (now - W.leaving > 30000) runLeave(!!W.leaveHow.ok, W.leaveHow); return; }

    if (!W.id) { W.id = lectureId(); W.url = location.pathname; }
    if (!W.id) {
      if (now - W.openedAt > 15000) return runLeave(false);
      return setStatus(tr('Это не страница урока – жду...'));
    }
    // Плеер сам перескочил на другой урок. Засчитано ли наше видео, спрашиваем у Coursera;
    // если нет – возвращаемся и пересматриваем на 2×.
    if (lectureId() !== W.id) {
      if (!W.awayAt) W.awayAt = now;
      delete document.documentElement.dataset.chSpeed;
      const other = document.querySelector('video');
      if (other && !other.paused) other.pause();
      if (W.apiDone) return runLeave(true);
      if (now - W.apiAt > 5000) { W.apiAt = now; runCheckDone().catch(() => {}); }
      if (now - W.awayAt < RUN_TICK_WAIT) return setStatus(tr('Плеер ушел дальше – проверяю, засчитано ли видео...'));
      if (W.rate === RUN_RETRY_RATE) return runLeave(false);
      runSlowDown();
      W.leaving = now; W.leaveHow = { ok: false };
      setStatus(tr`Не засчитано – возвращаюсь пересмотреть на ${RUN_RETRY_RATE}×`);
      location.href = W.url + '#ch-run';
      return;
    }
    W.awayAt = 0;

    // Вопрос посреди видео: решаем, видео в это время законно стоит
    if (videoQuizDialog()) {
      if (!W.quizAt) W.quizAt = now;
      W.still = 0; W.tickAt = now;
      if (now - W.quizAt > 180000) return runLeave(false);
      autoVideoQuiz();
      return;
    }
    W.quizAt = 0;

    if (W.apiDone || tickState() === 'yes') return runLeave(true);
    if (pageItem()[1] !== 'lecture') return runReadingTick(now);

    const v = document.querySelector('video');
    if (!W.endedAt) {
      const going = runWatchVideo(v, now);
      if (W.leaving || W.reloading) return;
      if (!v) return setStatus(tr('Жду загрузки видео...'));
      v.muted = true; // без звука браузер разрешает запускать видео сам
      document.documentElement.dataset.chSpeed = String(W.rate); // speed.js не дает плееру сбросить скорость
      if (v.playbackRate !== W.rate) v.playbackRate = W.rate;
      const dur = v.duration;
      if (!(dur > 0)) { if (v.paused) v.play().catch(() => {}); return setStatus(tr('Жду загрузки видео...')); }

      // Плеер возобновляет с места прошлой остановки. Досмотреть только хвост мало –
      // Coursera не засчитает, поэтому в первые секунды возвращаемся в начало.
      if (!W.seenAt) W.seenAt = now;
      if (now - W.seenAt < 15000 && v.currentTime > (now - W.seenAt) / 1000 * W.rate + 8) {
        v.currentTime = 0;
        W.lastT = 0; W.lastBuf = -1;
      } else if (v.ended || v.currentTime >= dur - 0.3) {
        W.endedAt = now;
      }
      if (!W.endedAt) {
        if (v.paused) v.play().catch(() => {});
        if (going) setStatus(tr`:play: Смотрю на ${W.rate}×: ${mmss(v.currentTime)} / ${mmss(dur)}`);
        return;
      }
      delete document.documentElement.dataset.chSpeed;
    }

    const waited = now - W.endedAt;
    if (now - W.apiAt > 5000) { W.apiAt = now; runCheckDone().catch(() => {}); }
    if (waited < RUN_TICK_WAIT) return setStatus(tr`Досмотрел – жду галочку :check: (${Math.round(waited / 1000)} сек)`);
    if (v && W.rate !== RUN_RETRY_RATE) {
      runSlowDown();
      W.endedAt = 0; W.seenAt = 0; W.lastT = -1; W.lastBuf = -1; W.playedMs = 0; W.still = 0; W.tickAt = now;
      v.currentTime = 0;
      return setStatus(tr`Галочки нет – пересматриваю на ${RUN_RETRY_RATE}×`);
    }
    runLeave(false);
  }

  // Сторож в background.js раз в полминуты спрашивает каждое окно. Заодно это будит
  // проверку, если браузер притормозил таймеры скрытого окна. Нет ответа – окно перезапустят.
  if (isTop && RUN_MODE) {
    chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
      if (msg?.type !== 'CH_RUN_PING') return;
      runMine = true; // сторож опрашивает только вкладки прогона
      if (!runW.finished && !aiBusy) runWindowTick();
      reply({ going: runW.still <= RUN_NUDGE, finished: runW.finished });
    });
  }

  // ---------- Прогон видео курса в нескольких окнах ----------
  // Один поток упирается в требование Coursera: реального времени надо >= ~1/3
  // длины видео, то есть быстрее 3× не засчитает. Зато окна играют параллельно,
  // поэтому гоним одну очередь в несколько окон сразу.
  let runWatch = 0, runEnd = null, runStopped = false, closing = false, stoppedByUser = false;
  let stopSeq = 0; // растет при каждой остановке: прогон, который еще собирал список, уже не начнется
  // «Закрыть курс целиком» закончил: системное уведомление видно и поверх других программ
  function notifyDone() {
    if (!alive() || !/\/learn\/[^/]+/.test(location.pathname)) return;
    // Если прогон остановила Coursera, причина может быть только в строке чтений
    const text = [said.status, runStopped && said.readings].filter(Boolean).join(' ');
    try { chrome.runtime.sendMessage({ type: 'CH_DONE', text }, () => void chrome.runtime.lastError); } catch (_) {}
  }
  // Отдельная строка под статусом: ход отметки чтений, пока в самом статусе идут видео
  function sayReadings(msg) {
    said.readings = plainText(msg);
    const el = document.getElementById('ch-status-read');
    if (el) { showText(el, msg && ':book: ' + msg); el.style.display = msg ? 'block' : 'none'; }
  }
  // readingsOnly – только ридинги (для «Закрыть курс целиком»), types – какие именно,
  // note – что показать в начале итога, say – куда писать ход. Завершается вместе с прогоном.
  async function startCourseRun({ readingsOnly = false, types = RUN_READINGS, note = '', say = setStatus } = {}) {
    const slug = location.pathname.match(/\/learn\/([^/]+)/)?.[1];
    const seq = stopSeq;
    const quiet = say !== setStatus; // отдельная строка: пишем только по делу
    if (!slug) return say(quiet ? '' : tr('Открой любую страницу внутри курса (/learn/...).'));

    say(tr('Собираю список уроков курса...'));
    let urls, total, meta, locked = 0, noConsent = 0;
    try {
      const r = await fetch(
        `/api/onDemandCourseMaterials.v2/?q=slug&slug=${encodeURIComponent(slug)}&includes=items` +
        `&fields=onDemandCourseMaterialItems.v2(name,contentSummary,isLocked)`, { credentials: 'include' });
      if (r.status === 429) { parStop?.abort('blocked'); return say(tr(BLOCK_MSG)); }
      if (!r.ok) return say(tr`Курс не отдает список: HTTP ${r.status}`);
      const b = await r.json();
      const type = (it) => it.contentSummary?.typeName;
      const all = b?.linked?.['onDemandCourseMaterialItems.v2'] || [];
      // Ридинги первыми: они короткие
      const items = [...all.filter(it => types.includes(type(it))),
        ...(readingsOnly ? [] : all.filter(it => type(it) === 'lecture'))];
      total = items.length;

      // Уже пройденное не открываем
      meta = { userId: await courseraUserId(), courseId: b?.elements?.[0]?.id };
      const done = meta.userId && meta.courseId
        ? await completedItems(meta.userId, meta.courseId).catch(() => ({})) : {};
      if (done.status === 429) { parStop?.abort('blocked'); return say(tr(BLOCK_MSG)); }
      if (done.status === 403) return say(tr('Этот аккаунт не записан на курс – уроки не откроются. Запишись или войди в другой аккаунт.'));
      // Адрес без префикса организации: под ним страницы видео не открываются
      const left = items.filter(it => !done.set?.has(it.id));
      locked = left.filter(it => it.isLocked).length;
      const open = left.filter(it => !it.isLocked);
      const allowed = (await readLabsOk()) ? open : open.filter(it => type(it) !== 'ungradedLti');
      noConsent = open.length - allowed.length;
      urls = allowed
        .map(it => `${location.origin}/learn/${slug}/${type(it)}/${it.id}/${it.slug || 'x'}#ch-run`);
    } catch (err) { return say(tr('Список уроков: ') + err.message); }

    const pre = note ? (note.endsWith(tr(' Нажми F5.')) ? note.slice(0, -tr(' Нажми F5.').length) : note) + ' ' : '';
    const closed = (locked ? tr` Закрыто самой Coursera: ${locked}.` : '')
      + (noConsent ? tr` Лаб без согласия на отправку данных не запущено: ${noConsent}.` : '');
    if (quiet && !urls.length) return say('');
    if (!total) return say(pre + (readingsOnly ? tr('Чтений и лаб в курсе нет.') : tr('Видео, чтений и лаб в курсе не нашлось.')));
    if (!urls.length) return say(tr`${pre}${readingsOnly ? tr('Чтения и лабы') : tr('Видео, чтения и лабы')}: отмечать больше нечего.${closed}`);

    if (seq !== stopSeq) return say(quiet ? '' : tr('Окна прогона закрыты.'));

    // На управляющей вкладке автоскип ставим на паузу, чтобы она не лезла
    // в ту же работу, что и окна прогона. Снимется кнопкой «Стоп» или когда прогон закончится.
    skipSuspended = true;
    delete document.documentElement.dataset.chSpeed;

    const n = Math.max(1, Math.min(6, parseInt(document.getElementById('ch-run-n')?.value, 10) || 3));
    return new Promise((ended) => {
      const failed = (msg) => { skipSuspended = false; say(msg); ended(); };
      chrome.runtime.sendMessage({ type: 'CH_RUN_START', urls, windows: n, meta }, (res) => {
        if (chrome.runtime.lastError) return failed(tr('Прогон: ') + chrome.runtime.lastError.message);
        if (!res?.ok) return failed(tr('Прогон не стартовал: ') + (res?.error || tr('неизвестно')));
        say(readingsOnly
          ? tr`Отмечаю чтения и лабы: ${res.total}, окон ${res.started}. Окна закроются сами.`
          : tr`Прогон пошел: ${res.started} окон, ${res.total} уроков, видео на ${RUN_RATE}×. `
            + tr`Сторож следит, чтобы ничего не вставало. Окна закроются сами.`);
        watchCourseRun(pre, closed, say).then(ended);
      });
    });
  }

  // Управляющая вкладка показывает ход прогона и включает автоскип обратно, когда он закончен
  function watchCourseRun(pre = '', closed = '', say = setStatus) {
    clearInterval(runWatch);
    runEnd?.(); // прежний прогон, если был, заменен этим
    const ended = new Promise((res) => { runEnd = res; });
    let last = '';
    runWatch = setInterval(() => {
      if (!alive()) return clearInterval(runWatch);
      chrome.runtime.sendMessage({ type: 'CH_RUN_STATE' }, (s) => {
        if (chrome.runtime.lastError || !s) return;
        const bad = s.failed ? tr`, не засчитано ${s.failed}` : '';
        if (!s.windows || s.stopped || s.done >= s.total) {
          clearInterval(runWatch);
          skipSuspended = false;
          if (s.blocked) { runStopped = true; parStop?.abort('blocked'); } // второй проход чтений и прямые запросы тоже прекращаем
          runEnd?.();
          say(s.blocked
            ? tr`${tr(BLOCK_MSG)} Прогон остановлен, готово ${s.done - s.failed} из ${s.total}. Запустишь снова – продолжит с непройденных.`
            : s.stopped
            ? tr('Прогон остановлен: 5 видео подряд не засчитались. Проверь вход и запись на курс.')
            : !s.total ? tr('Окна прогона закрыты.')
            : say !== setStatus ? tr`Отмечено кнопкой: ${s.done - s.failed} из ${s.total}.`
            : tr`${pre}Прогон закончен: ${s.done}/${s.total}${bad}.${closed} Окна закрыты, нажми F5.`);
        } else {
          const text = s.net === false
            ? tr`Прогон: готово ${s.done}/${s.total}. Нет связи с Coursera – жду, продолжу сам.`
            : tr`Прогон: готово ${s.done}/${s.total}${bad}. Идут ${s.going} из ${s.windows} окон`
              + (s.fixes ? tr`, остановок исправлено ${s.fixes}.` : '.');
          if (text !== last) { last = text; say(text); }
        }
      });
    }, 5000);
    return ended;
  }

  // ---------- Параллельный API-прогон ----------
  // По каждому видео плеер шлет серверу ровно три сигнала: play, записи
  // прогресса и ended – все с пустым телом, и больше никуда не ходит (в его
  // чанке только onDemandLectureAssets, onDemandVideoProgresses, opencourse
  // и userNotes). Реальное проигрывание сервер проверить нечем – он требует
  // двух вещей, и обе подделываются (замер 17.12 на двух нетронутых видео):
  //   1) запись прогресса по videoId должна существовать. Без нее ended дает
  //      400 «No video progress found for user ... on video ...» – вот из-за
  //      чего и ломался прямой API-скип, а вовсе не из-за одного лишь времени;
  //   2) между play и ended должно пройти ~треть длины ролика: 3× (33–36%)
  //      проходит, 4× (27%) нет.
  // Сверка идет по itemId, так что интервалы разных видео отсчитываются
  // одновременно – проверено: два видео закрывались параллельно. Значит курс
  // закрывается за 40% самого длинного ролика, а не за сумму всех.
  const PAR_FRAC = 0.40;      // выдержка – 40% длины, с запасом над порогом ~1/3
  const PAR_STAGGER = 300;    // пауза между play-запросами, чтобы не словить 429
  let parBusy = false;
  let parStop = null; // AbortController текущего прогона; причина – 'user' или 'blocked' (ответ 429)

  // Все запросы прогона идут отсюда: после «Стоп» или 429 ни один новый не уйдет
  async function parFetch(url, opts, stop) {
    if (stop.signal.aborted) throw new Error('stopped');
    const r = await logFetch(url, { ...opts, credentials: 'include', signal: stop.signal });
    if (r.status === 429 && !stop.signal.aborted) {
      runStopped = true;
      stopSeq++;
      stop.abort('blocked');
      course.at = Date.now() + 300000; // карточка прогресса тоже ждет, см. loadCourse()
      runTell('CH_RUN_STOP'); // окна чтений и лаб продлили бы блокировку
    }
    return r;
  }
  // Пауза, которую остановка прерывает сразу
  const parSleep = (ms, { signal }) => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const end = () => { clearTimeout(timer); signal.removeEventListener('abort', end); resolve(); };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end);
  });

  async function parCourse(slug, stop) {
    const r = await parFetch(
      `/api/onDemandCourseMaterials.v2/?q=slug&slug=${encodeURIComponent(slug)}&includes=items&fields=onDemandCourseMaterialItems.v2(name,contentSummary)`,
      {}, stop);
    if (!r.ok) throw new Error(tr`курс не загрузился: HTTP ${r.status}`);
    const d = await r.json();
    const all = d?.linked?.['onDemandCourseMaterialItems.v2'] || [];
    const videos = all
      .filter(it => it.contentSummary?.typeName === 'lecture')
      .map(it => ({
        id: it.id,
        name: it.name || it.id,
        dur: Math.round((it.contentSummary?.definition?.duration || 0) / 1000)
      }))
      .filter(x => x.dur > 0);
    const readings = all.filter(it => it.contentSummary?.typeName === 'supplement')
      .map(it => ({ id: it.id, name: it.name || it.id }));
    // Остальное API не закрывает – покажем в итоге, чтобы было видно, что осталось
    const otherTypes = [...new Set(all
      .filter(it => !['lecture', 'supplement'].includes(it.contentSummary?.typeName))
      .map(it => it.contentSummary?.typeName).filter(Boolean))];
    return { courseId: d?.elements?.[0]?.id, videos, readings, otherTypes };
  }

  // Поддельные записи прогресса – те же, что плеер пишет на отметках 25/50/75%.
  async function parFakeProgress({ userId, courseId, itemId, dur, headers, waitMs, startedAt, stop }) {
    let videoId = null;
    try {
      const d = await (await parFetch(`/api/onDemandLectureVideos.v1/${courseId}~${itemId}?includes=video`,
        {}, stop)).json();
      videoId = d?.linked?.['onDemandVideos.v1']?.[0]?.id || null;
    } catch (_) {}
    if (!videoId) return;
    const pid = `${userId}~${courseId}~${videoId}`;
    for (const f of [0.25, 0.5, 0.75]) {
      const due = startedAt + waitMs * f - Date.now();
      if (due > 0) await parSleep(due, stop);
      if (stop.signal.aborted) return;
      await parFetch(`/api/onDemandVideoProgresses.v1/${pid}`, {
        method: 'PUT', headers,
        body: JSON.stringify({ viewedUpTo: Math.round(dur * f * 1000), videoProgressId: pid })
      }, stop).catch(() => {});
    }
  }

  // Одно видео: play → (подделка прогресса) → выдержка → ended.
  async function parOne({ userId, slug, courseId, it, headers, withProgress, stop }) {
    const base = `/api/opencourse.v1/user/${userId}/course/${encodeURIComponent(slug)}/item/${it.id}/lecture/videoEvents`;
    const ev = (name) => parFetch(`${base}/${name}?autoEnroll=false`, {
      method: 'POST', headers, body: JSON.stringify({ contentRequestBody: {} })
    }, stop).catch(() => null);

    const startedAt = Date.now();
    const waitMs = Math.round(it.dur * PAR_FRAC * 1000);
    const playRes = await ev('play');

    if (withProgress) {
      await parFakeProgress({ userId, courseId, itemId: it.id, dur: it.dur, headers, waitMs, startedAt, stop });
    }
    const left = startedAt + waitMs - Date.now();
    if (left > 0) await parSleep(left, stop);
    if (stop.signal.aborted) return null;

    const er = await ev('ended');
    let why = er ? '' : tr('нет ответа');
    if (er && !er.ok) {
      why = `HTTP ${er.status}`;
      try { why = JSON.parse(await er.clone().text()).message || why; } catch (_) {}
    }
    return { item: it.id, name: it.name, ok: !!er?.ok, why, play: playRes ? playRes.status : 'ERR' };
  }

  // Закрывает курс целиком: сначала ридинги, потом все видео одновременно.
  async function apiParallelRun() {
    if (parBusy) return;
    const slug = location.pathname.match(/\/learn\/([^/]+)/)?.[1];
    if (!slug) return setStatus(tr('Открой любую страницу внутри курса (/learn/...).'));
    if (!/CSRF3-Token=/.test(document.cookie)) return setStatus(tr('Нет CSRF3-Token – залогинься на Coursera.'));

    // Глушим плеер, чтобы он не слал свои события поверх наших. Автоскип
    // на это время и так молчит: его интервал смотрит на parBusy.
    delete document.documentElement.dataset.chSpeed;
    const vid = document.querySelector('video');
    if (vid && !vid.paused) vid.pause();

    parBusy = true;
    const stop = parStop = new AbortController();
    let nVideos = 0, nReadings = 0, readOk = 0, ok = 0;
    const halted = () => setStatus(stop.signal.reason === 'blocked' ? tr(BLOCK_MSG)
      : tr`Остановлено, новых запросов не будет. Засчитано: видео ${ok} из ${nVideos}, ридинги ${readOk} из ${nReadings}.`);
    try {
      setStatus(tr('Читаю список уроков курса...'));
      const userId = await courseraUserId();
      if (!userId) return setStatus(tr('Не удалось получить userId.'));
      const { courseId, videos, readings, otherTypes } = await parCourse(slug, stop);
      nVideos = videos.length; nReadings = readings.length;
      if (!courseId || !videos.length) return setStatus(tr('Видео в курсе не найдены.'));
      const headers = courseraHeaders();

      // Замерено 17.12: голый play + выдержка 40% → 400 «No video progress found
      // for user ... on video ...», а с поддельными записями прогресса → 200 и
      // progressState: "Completed". Поэтому с прогрессом – режим по умолчанию;
      // проверка нужна, только если сервер и его перестанет принимать.
      const mode = localStorage.getItem('ch_par_mode') || 'progress';
      if (mode === 'none') return setStatus(tr('Проверка показала, что сервер эту лазейку не принимает – запусти «Смотреть в нескольких окнах».'));
      const withProgress = mode === 'progress';

      // Ридинги закрываются одним запросом каждый – делаем их первыми,
      // пока не начался долгий параллельный отсчет по видео.
      for (let i = 0; i < readings.length; i++) {
        if (!alive() || stop.signal.aborted) break;
        setStatus(tr`Ридинги: ${i + 1} из ${readings.length} (закрыто ${readOk})`);
        try {
          const r = await parFetch('/api/onDemandSupplementCompletions.v1', {
            method: 'POST', headers,
            body: JSON.stringify({ userId, courseId, itemId: readings[i].id })
          }, stop);
          if (r.ok) readOk++;
        } catch (_) {}
        await parSleep(150, stop);
      }
      if (stop.signal.aborted) return halted();

      const longest = Math.round(Math.max(...videos.map(x => x.dur)) * PAR_FRAC);
      const etaMin = Math.ceil((longest + videos.length * PAR_STAGGER / 1000) / 60);
      let done = 0, lastWhy = '';
      setStatus(tr`Параллельно: ${videos.length} видео, ожидаемо ~${etaMin} мин. Не закрывай вкладку.`);

      const results = await Promise.all(videos.map(async (it, i) => {
        await parSleep(i * PAR_STAGGER, stop);
        if (!alive() || stop.signal.aborted) return null;
        const r = await parOne({ userId, slug, courseId, it, headers, withProgress, stop });
        if (!r) return null;
        done++; if (r.ok) ok++; else lastWhy = r.why;
        setStatus(tr`Параллельно: засчитано ${ok} из ${done} отработавших (всего ${videos.length})`);
        return r;
      }));
      if (stop.signal.aborted) return halted();

      const bad = results.filter(r => r && !r.ok).length;
      setStatus(tr`Готово: видео ${ok} из ${videos.length}, ридинги ${readOk} из ${readings.length}.`
        + (bad ? tr` Не прошло видео: ${bad}${lastWhy ? ` (${lastWhy})` : ''}.` : '')
        + (otherTypes.length ? tr` Через API не закрываются: ${otherTypes.join(', ')}.` : '')
        + tr(' Нажми F5.'));
    } catch (err) {
      if (stop.signal.aborted) return halted();
      setStatus(tr('Параллельный прогон: ') + err.message);
    } finally {
      parBusy = false;
    }
  }

  // ---------- Text replies (discussion prompts, written answers) ----------

  let lastFocusedEditor = null;
  // Короткие ответы на Coursera – это обычные <input type="text">, а не textarea.
  // Их в поиске не было вовсе: на тесте с двенадцатью такими полями кнопка их
  // не видела и писала в единственную найденную textarea, поверх готового ответа.
  const TEXT_INPUT = 'input:not([type]),input[type="text"],input[type="email"],input[type="url"],input[type="tel"],input[type="number"]';
  const EDITOR_SEL = '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], textarea, ' + TEXT_INPUT;
  const isEditable = (el) => el && el.nodeType === 1
    && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.matches(TEXT_INPUT)) || el.isContentEditable);
  let focusedIframe = false;
  if (isTop) window.addEventListener('blur', () => {
    setTimeout(() => { if (document.activeElement?.tagName === 'IFRAME') { focusedIframe = true; lastFocusedEditor = null; } }, 0);
  });
  document.addEventListener('focusin', (e) => {
    let el = e.target;
    if (isEditable(el) && !el.closest('#ch-helper-panel')) focusedIframe = false;
    if (!isEditable(el) || el.closest('#ch-helper-panel')) return;
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    lastFocusedEditor = el;
  }, true);

  const NOT_ANSWER = /search|поиск|coach|chat|чат|ask\b|спросить|message|сообщени|filter|фильтр/i;

  function visibleBig(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    // пропуски внутри предложения – узкие <input>, их тоже берем
    return r.width >= (el.tagName === 'INPUT' ? 30 : 150) && r.height >= 14;
  }

  const letters = (t) => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  // Все видимые поля страницы, кроме шапки сайта с поиском
  function allEditors() {
    return Array.from(document.querySelectorAll(EDITOR_SEL))
      .filter(el => !el.closest('#ch-helper-panel, header, nav, [role="banner"], [role="search"]'))
      .filter(el => el.getAttribute('aria-hidden') !== 'true') // скрытый двойник поля для расчета высоты
      .filter(el => !el.disabled && !el.readOnly && el.getAttribute('aria-readonly') !== 'true')
      .filter(el => !(el.parentElement && el.parentElement.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')))
      .filter(visibleBig);
  }

  function findEditors() {
    const all = allEditors();
    const label = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('data-placeholder'), el.id, el.className && String(el.className),
      el.closest('[class*="coach" i], [class*="chat" i], [class*="search" i], [role="search"], [role="dialog"][aria-label*="coach" i]') ? 'chat' : ''].join(' ');
    const good = all.filter(el => !NOT_ANSWER.test(label(el)));
    return good.length ? good : all;
  }

  function editorText(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value.trim();
    // Slate-редактор Coursera рисует подсказку «Enter text here» прямо внутри
    // поля (span contenteditable=false) – это не текст ответа, поле пустое.
    const c = el.cloneNode(true);
    c.querySelectorAll('[contenteditable="false"], [data-slate-placeholder], [data-placeholder]').forEach(n => n.remove());
    return (c.textContent || '').replace(/[\u200B\uFEFF]/g, '').trim();
  }

  // Блок одного вопроса. Раньше в ИИ уходил весь текст страницы до поля – на
  // тесте из шестнадцати заданий это все предыдущие вопросы разом, и ответ
  // выходил ни о чем. Coursera кладет каждый вопрос в свой контейнер.
  function questionBlock(el) {
    let n = el.parentElement;
    while (n && n !== document.body) {
      if (n.matches('[data-testid^="part-"], [role="group"], [role="listitem"], li')) {
        const t = (n.innerText || '').replace(/\s+/g, ' ').trim();
        if (t.length >= 40) return t.slice(0, 2500);
      }
      n = n.parentElement;
    }
    return '';
  }

  // Взаимная проверка (peer): каждый вопрос с полем лежит в своей «части».
  const PEER_PART = '.rc-SubmissionPartEditView';
  const TOO_SHORT_RE = /недостаточно развернут|слишком коротк|minimum word count|(?:isn[’']t|is not|not) (?:quite )?long enough|needs? to be longer/i;
  // Служебные фразы, которые не относятся к самому вопросу
  const dropNoise = (t) => t
    .replace(/copy and paste your (?:answer|response)s?[^.\n]*\.?(?:[ \t]*if needed, you can edit[^.\n]*\.?)?/gi, '')
    .split('\n').filter(l => !TOO_SHORT_RE.test(l) && !/^(enter (your )?text here|введите текст здесь)$/i.test(l.trim())).join('\n');
  const lines = (t) => dropNoise((t || '').replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n')).replace(/\n{2,}/g, '\n').trim();

  // Текст куска страницы с переносами строк и без чужих ответов
  function nodeText(node) {
    node.querySelectorAll('script, style, nav, aside, button, textarea, [contenteditable="true"], [role="textbox"], [role="navigation"], [role="toolbar"], #ch-helper-panel').forEach(n => n.remove());
    node.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
    node.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6').forEach(n => n.append('\n'));
    return lines(node.textContent);
  }

  function textBetween(from, editor) {
    const root = document.querySelector('main') || document.body;
    try {
      const range = document.createRange();
      if (from) range.setStartAfter(from); else range.setStart(root.contains(editor) ? root : document.body, 0);
      range.setEndBefore(editor);
      return nodeText(range.cloneContents());
    } catch (_) { return ''; }
  }

  // Вопрос именно этого поля и общий контекст отдельно. Раньше большому полю уходили
  // последние 4000 символов страницы – со всеми прошлыми вопросами и уже написанными
  // ответами, поэтому ИИ отвечал сразу на все и часто не на том языке.
  function fieldTask(editor) {
    const part = editor.closest(PEER_PART);
    if (part) {
      const task = lines(Array.from(part.children).filter(c => !c.contains(editor)).map(c => c.innerText || '').join('\n'));
      if (task.length >= 15) return { task: task.slice(0, 5000), bg: '' };
    }
    const own = questionBlock(editor);
    if (own && (editor.tagName === 'INPUT' || own.length >= 300)) return { task: own, bg: '' };
    const before = findEditors().filter(x => x !== editor && !x.contains(editor) && !editor.contains(x)
      && (x.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (before.length) {
      const task = textBetween(before[before.length - 1], editor);
      if (task.length >= 40) return { task: task.slice(-4000), bg: textBetween(null, before[0]).slice(-3000) };
    }
    const all = textBetween(null, editor);
    if (all.length > 50) return { task: all.slice(-4000), bg: '' };
    // Текст самой панели в вопрос не берем: на время чтения убираем ее со страницы
    const p = document.getElementById('ch-helper-panel');
    if (p) p.style.display = 'none';
    try {
      return { task: ((document.querySelector('main') || document.body).innerText || '').slice(0, 4000), bg: '' };
    } finally {
      if (p) p.style.display = '';
    }
  }

  // Coursera пишет под полем «Ответ недостаточно развернутый…», пока текста мало
  function tooShort(editor) {
    const part = editor.closest(PEER_PART);
    if (part?.querySelector('.rc-MinWordCount')?.textContent.trim()) return true;
    return !!part && TOO_SHORT_RE.test((part.innerText || '').replace(editor.innerText || editor.value || '\u0000', ''));
  }

  // Описание задания (компания, ситуация) лежит на вкладке «Инструкции», а на «Моей работе»
  // его в странице нет. Читаем тем же запросом, каким его загружает сама Coursera.
  const peerBgCache = {};
  async function peerBackground() {
    const m = location.pathname.match(/\/learn\/([^/]+)\/peer\/([^/]+)/);
    if (!m) return '';
    const [, slug, item] = m;
    if (peerBgCache[item]) return peerBgCache[item];
    try {
      const api = '/api/onDemandPeerAssignmentInstructions.v1/';
      let url = performance.getEntriesByType('resource').map(r => r.name)
        .filter(u => u.includes(api) && u.includes('itemId=' + item)).pop();
      if (!url) {
        const userId = await courseraUserId();
        const c = await (await fetch(`/api/onDemandCourseMaterials.v2/?q=slug&slug=${encodeURIComponent(slug)}`, { credentials: 'include' })).json();
        const courseId = c?.elements?.[0]?.id;
        if (!userId || !courseId) return '';
        url = `${api}?q=latest&userId=${userId}&courseId=${courseId}&itemId=${item}&includes=gradingMetadata&fields=instructions`;
      }
      const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(10000) });
      if (!r.ok) return '';
      const ins = (await r.json())?.elements?.[0]?.instructions;
      const toText = (d) => {
        const html = d?.renderableHtmlWithMetadata?.renderableHtml || d?.value || '';
        return html ? nodeText(new DOMParser().parseFromString(html, 'text/html').body) : '';
      };
      const text = [toText(ins?.introduction?.definition),
        ...(ins?.sections || []).map(x => [x.title, toText(x.content?.definition)].filter(Boolean).join('\n'))].filter(Boolean).join('\n\n');
      return (peerBgCache[item] = text.slice(0, 7000));
    } catch (_) { return ''; }
  }

  const wordsIn = (t) => ((t || '').match(/[\p{L}\p{N}][\p{L}\p{N}’'-]*/gu) || []).length;

  // Сколько слов писать. Свой минимум Coursera на странице не показывает, поэтому без
  // явного числа в задании берем объем с запасом.
  function wordRange(task, part) {
    const W = '\\s*(?:-\\s*)?(?:words?|слов)';
    let m = task.match(new RegExp('(\\d{2,4})\\s*(?:-|–|—|to|and|до)\\s*(\\d{2,4})' + W, 'i'));
    if (m && +m[1] < +m[2]) return { min: +m[1], max: +m[2] };
    // «No more than 200» – это верхняя граница, хотя внутри есть «more than», а «no less than» – нижняя
    const NOT = '(?:\\b(?:not?|cannot)|n[’\']t)\\s+(?:be\\s+)?';
    const lo = task.match(new RegExp(`(?:at least|minimum(?: of)?|${NOT}(?:less|fewer) than|(?<!${NOT})more than|не менее|минимум|не меньше|от)\\s*(\\d{2,4})` + W, 'i'));
    const hi = task.match(new RegExp(`(?:${NOT}more than|not exceed(?:ing)?|maximum(?: of)?|max\\.?|up to|at most|under|(?<!${NOT})(?:less|fewer) than|не более|не больше|максимум|до)\\s*(\\d{2,4})` + W, 'i'));
    if (lo && hi && +lo[1] < +hi[1]) return { min: +lo[1], max: +hi[1], hard: true };
    if (lo) return { min: +lo[1], max: Math.round(lo[1] * 1.5) };
    if (hi) return { min: Math.round(hi[1] * 0.6), max: +hi[1], hard: true };
    m = task.match(new RegExp('(\\d{2,4})' + W, 'i'));
    if (m) return { min: Math.round(m[1] * 0.9), max: Math.round(m[1] * 1.2) };
    m = task.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*(?:-|–|to|or)\s*(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten))?\s+(?:complete |full )?sentences?\b/i);
    if (m && !part) {
      const n = (x) => ({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 })[x.toLowerCase()] || +x;
      return { min: n(m[1]) * 12, max: Math.max(n(m[2] || m[1]) * 30, 40) };
    }
    return part ? { min: 100, max: 220 } : { min: 130, max: 230 };
  }

  const fieldLabel = (el) => flat([el.labels?.[0]?.textContent, el.getAttribute('aria-label'),
    (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(i => i && document.getElementById(i)?.textContent).join(' '), el.placeholder].filter(Boolean).join(' '));

  // Убираем заголовки, **жирный** и *курсив*. Звездочки в формулах и коде (a*b*c, 2**3, COUNT(*))
  // и решетку в #include не трогаем: выделение стоит вплотную к словам, а снаружи от него – не буквы.
  function cleanText(text) {
    const EM = /(?<![\p{L}\p{N}*)\]])(\*{1,3})(?=[\p{L}\p{N}"'«“‘([$])(.+?)(?<=[^\s*([{])\1(?![\p{L}\p{N}*(])/gu;
    return text
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
      .replace(EM, '$2')
      .replace(EM, '$2') // курсив внутри жирного
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const flat = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const escapeHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function insertedState(el, text) {
    const tight = (t) => (t || '').replace(/\s+/g, '');
    const have = tight(editorText(el));
    if (!have) return 'empty';
    // Абзацы в textContent склеены, поэтому сравниваем без пробелов. А строки «1. …»
    // редактор может превратить в настоящий список – тогда цифр и тире в тексте нет.
    for (const want of [tight(text), tight(text.replace(/^\s*(?:\d+[.)]|[-•*])\s+/gm, ''))]) {
      const head = want.slice(0, 40), tail = want.slice(-25);
      if (!have.includes(head) || !have.includes(tail)) continue;
      return have.split(head).length > want.split(head).length ? 'double' : 'ok';
    }
    return 'partial';
  }

  async function waitInserted(el, text, ms) {
    const until = Date.now() + ms;
    let st = insertedState(el, text);
    while (st !== 'ok' && st !== 'double' && Date.now() < until) {
      await sleep(100);
      st = insertedState(el, text);
    }
    return st;
  }

  async function activate(el) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    await sleep(120);
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + 10, clientY: r.top + 10 };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try { el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, opts) : new MouseEvent(type, opts)); } catch (_) {}
    }
    try { window.focus(); } catch (_) {}
    el.focus({ preventScroll: true });
    await sleep(120);
  }

  async function selectAllIn(el) {
    el.focus({ preventScroll: true });
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') { el.select(); return; }
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('selectAll');
    await sleep(120);
  }

  async function fillEditor(el, text) {
    await activate(el);

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      await selectAllIn(el);
      document.execCommand('insertText', false, text);
      if (await waitInserted(el, text, 400) !== 'ok') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(300);
      return insertedState(el, text) === 'ok';
    }

    const paragraphs = text.split(/\n+/).map(t => t.trim()).filter(Boolean);
    const paste = (withHtml) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', paragraphs.join('\n\n'));
      if (withHtml) dt.setData('text/html', paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join(''));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    };
    const framework = el.matches('[data-slate-editor], .ProseMirror, .public-DraftEditor-content, .ql-editor, .ck-editor__editable, [data-lexical-editor], .mce-content-body')
      || !!el.querySelector('[data-slate-node], [data-contents], [data-offset-key], [data-lexical-text]');
    const attempts = [
      async () => paste(false),
      async () => paste(true),
      async () => {
        paragraphs.forEach((p, i) => {
          if (i) document.execCommand('insertParagraph');
          document.execCommand('insertText', false, p);
        });
      },
      async () => {
        if (framework) return;
        el.innerHTML = paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join('');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      }
    ];

    for (const attempt of attempts) {
      if (!el.isConnected) return false;
      await selectAllIn(el);
      try { await attempt(); } catch (_) {}
      const st = await waitInserted(el, text, 1200);
      if (st === 'ok') { el.dispatchEvent(new Event('input', { bubbles: true })); return true; }
      if (st === 'double') {
        await selectAllIn(el);
        document.execCommand('delete');
        await sleep(150);
      }
    }
    return insertedState(el, text) === 'ok';
  }

  // Редактор Coursera «Enter text here» до клика бывает простым div без
  // contenteditable – тогда его не видно как поле. Кликаем по таким
  // заглушкам, чтобы редактор включился, и только потом ищем поля.

  // Рецензия (peer review): в каждом критерии без выбора ставит вариант с наибольшим числом баллов.
  // Уже выбранное не трогает, ничего не отправляет. Работает только на страницах взаимной проверки:
  // в обычном тесте «3 points» может быть вариантом ответа, а не баллом.
  function pickMaxPoints() {
    if (!/^\/learn\/[^/]+\/peer\//.test(location.pathname)) return 0;
    const radios = Array.from(document.querySelectorAll('input[type="radio"]'))
      .filter(r => !r.closest('#ch-helper-panel') && !r.disabled);
    const groups = new Map();
    for (const r of radios) {
      const key = r.name || (r.closest('[role="radiogroup"], fieldset') || r.parentElement);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    let n = 0;
    for (const list of groups.values()) {
      if (list.length < 2 || list.some(r => r.checked)) continue;
      let best = null, bestPts = -1;
      for (const r of list) {
        const lab = (r.labels && r.labels[0]) || r.closest('label') || r.parentElement;
        const m = ((lab && lab.textContent) || '').match(/(\d+(?:[.,]\d+)?)\s*(points?|балл)/i);
        if (!m) continue;
        const pts = parseFloat(m[1].replace(',', '.'));
        if (pts > bestPts) { bestPts = pts; best = r; }
      }
      if (!best) continue;
      best.click();
      if (!best.checked) { const lab = (best.labels && best.labels[0]) || best.closest('label'); if (lab) lab.click(); }
      if (best.checked) n++;
    }
    return n;
  }

  async function activateLazyEditors() {
    const PH = /enter (your )?text here|enter your answer|type your answer|введите (текст|ответ)/i;
    const cands = Array.from(document.querySelectorAll('[role="textbox"], [class*="editor" i], [class*="placeholder" i], [data-placeholder], div, p, span'))
      .filter(el => !el.closest('#ch-helper-panel'))
      .filter(el => !el.isContentEditable && !el.querySelector('[contenteditable="true"], [contenteditable=""], textarea, input'))
      .filter(el => el.getAttribute('role') === 'textbox' || PH.test(el.getAttribute('data-placeholder') || '')
        || (el.children.length === 0 && PH.test((el.textContent || '').trim()) && (el.textContent || '').trim().length < 40));
    let clicked = 0;
    for (const el of cands.slice(0, 6)) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const box = el.closest('[class*="editor" i], [role="textbox"]') || el;
      ['mousedown', 'mouseup', 'click'].forEach(t => box.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })));
      try { box.focus?.(); } catch (_) {}
      clicked++;
    }
    if (clicked) await sleep(500);
    return clicked;
  }

  let rewriteUntil = 0, justWritten = new Set();

  async function writeInCurrentDocument() {
    await activateLazyEditors();
    let editors = findEditors();
    let focused = lastFocusedEditor && lastFocusedEditor.isConnected && visibleBig(lastFocusedEditor) ? lastFocusedEditor : null;
    // Поле, в которое кликнули, могло не попасть в общий поиск – добавим его
    if (focused && !editors.includes(focused)) editors = [focused, ...editors];
    if (!editors.length) return false;

    let lastModel = '';
    // Целимся во ВСЕ пустые поля страницы. Раньше здесь стояло «есть
    // запомненный фокус – значит только он», и из-за этого после любого
    // клика в поле ответ писался ровно в одно место, а остальные задания
    // на странице оставались пустыми.
    // Поле, под которым Coursera пишет «ответ недостаточно развернутый», тоже считаем незаконченным.
    let targets = editors.filter(el => !editorText(el) || tooShort(el));
    const rewriteArmed = Date.now() < rewriteUntil;
    rewriteUntil = 0;
    if (!targets.length) {
      // Все поля уже с текстом. Раньше в этом случае ответ молча переписывался
      // поверх первого поля – выглядело как «нажал, и ничего не изменилось».
      if (focused) targets = [focused];
      else if (rewriteArmed) {
        targets = editors.filter(el => !justWritten.has(el));
        if (!targets.length) targets = editors;
      } else {
        rewriteUntil = Date.now() + 30000;
        justWritten = new Set();
        setStatus(tr`Все поля (${editors.length}) уже заполнены. Нажми еще раз в течение 30 с – перепишу все заново. Только одно – кликни в него и нажми.`);
        return true;
      }
    }
    // короткий черновик дополняем, а не выбрасываем
    const drafts = new Map(targets.filter(el => editorText(el) && tooShort(el)).map(el => [el, editorText(el)]));
    const peerBg = await peerBackground();
    let okCount = 0;

    // Поля группируем по вопросам: если в одном вопросе несколько пропусков,
    // ИИ получает его целиком с метками [ПРОПУСК 1], [ПРОПУСК 2]... и отвечает
    // на все сразу – иначе он не понимает, какой именно пропуск заполняет.
    const groupsMap = new Map();
    targets.forEach(el => {
      // В группу собираем только однострочные пропуски. Большое поле для текста
      // (эссе) – всегда отдельный запрос: раньше «Project Title» и поле ответа
      // попадали в одну группу, и ответ на эссе обрезался до одной строки.
      const key = el.tagName === 'INPUT' ? (questionBlockEl(el) || el) : el;
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(el);
    });
    const groups = [...groupsMap.entries()];

    // Запросы к ИИ идут параллельно, а вставка – строго по одному полю:
    // вставка держится на фокусе и выделении, и одновременные вставки
    // уводили текст не туда или стирали его.
    let fillChain = Promise.resolve();
    const fillOne = (el, item) => {
      const { text } = item;
      const p = fillChain.then(async () => {
        item.ok = !!el && await fillEditor(el, text).catch(() => false);
        if (item.ok) okCount++;
        else failMsg = failMsg || tr('Не все вставилось: ответ открыт в панели, скопируй его оттуда.');
        item.done = true;
        doneN++; progress(); report();
      });
      fillChain = p.catch(() => {});
      return p;
    };

    const POOL = 3;
    const essays = [];
    // Для панели: что вышло с каждым полем, по порядку на странице
    const items = targets.map(() => ({ title: '', text: '', ok: false, done: false }));
    const report = () => {
      const m = { type: 'CH_ANSWER', from: INSTANCE, total: items.length,
        items: items.filter(i => i.done).map(({ title, text, ok }) => ({ title, text, ok })) };
      if (isTop) takeAnswer(m); else relay('top', m);
    };
    let started = 0, doneN = 0, failMsg = '';
    const progress = () => setStatus(
      tr`Поля: готово ${doneN} из ${targets.length}` + (doneN < targets.length ? tr(' – ИИ думает...') : ''));
    progress();

    const SHORT_TASK = /rewrite|revise|shorten|edit the following|more concise|give a .{0,20}word|перепиш|сократ|исправь предложение/i;
    const RULES_SHORT =
      `- выведи ровно то, что просят (слово, число, фразу или одно переписанное предложение);\n` +
      `- тот же язык, что и в задании;\n` +
      `- без пояснений, кавычек, markdown и вступлений;\n` +
      `- точно соблюдай ограничения задания: число слов, форму слова, орфографию и пунктуацию.\n`;

    await Promise.all(Array.from({ length: Math.min(POOL, groups.length) }, async () => {
      while (started < groups.length) {
        const [blockEl, els] = groups[started++];
        const mine = els.map(el => items[targets.indexOf(el)]);
        const multi = els.length > 1;
        const own = multi ? null : fieldTask(els[0]);
        const task = blockWithBlanks(blockEl, els) || (own || fieldTask(els[0])).task;
        const bg = peerBg || own?.bg || '';
        const inPart = !!els[0].closest(PEER_PART);
        let size = null, langSrc = task;

        let prompt;
        if (multi) {
          prompt = `Ты отличник онлайн-курса. В задании ниже ${els.length} пропусков, они отмечены [ПРОПУСК 1]...[ПРОПУСК ${els.length}].\n` +
            `Сначала внимательно разберись в задании, потом заполни КАЖДЫЙ пропуск.\n` +
            `Требования к каждому ответу:\n${RULES_SHORT}` +
            `Формат вывода – строго по строке на пропуск, без лишнего текста:\n` +
            els.map((_, i) => `${i + 1}: <ответ>`).join('\n') + `\n\nЗадание:\n${task}`;
        } else {
          const el = els[0];
          const inline = el.tagName === 'INPUT';
          // Однострочное поле с коротким окружением (например «Project Title»):
          // самого задания рядом нет, оно ниже по странице – даем ИИ всю страницу.
          const smallCtx = inline && flat(task.replace(/\[ПРОПУСК \d+\]/g, '')).length < 120;
          const label = fieldLabel(el);
          const isTitle = inline && (/title|назван|заголов/i.test(label) || (smallCtx && /title|название|заголов|тема|topic/i.test(task)));
          const page = bg || pageText();
          if (smallCtx || isTitle) langSrc = page;
          prompt = (smallCtx || isTitle)
            ? `Ты отличник онлайн-курса. На странице задания есть однострочное поле «${(isTitle && label) || flat(task.replace(/\[ПРОПУСК \d+\]/g, '')) || 'ответ'}».\n` +
              (isTitle ? `Придумай для него короткий подходящий заголовок по теме задания (3–8 слов).\n`
                       : `Впиши в него короткий правильный ответ по заданию.\n`) +
              `Требования:\n${RULES_SHORT}- никогда не выводи метки вроде [ПРОПУСК] – только сам текст.\n\n` +
              `Текст страницы задания:\n${page}`
            : (inline || (SHORT_TASK.test(task) && !inPart))
            ? `Ты отличник онлайн-курса. Ниже одно задание, ответ должен быть коротким` +
              (inline ? ' (место ответа отмечено [ПРОПУСК 1]; выведи то, что должно стоять на этом месте, а не саму метку)' : '') + `.\n` +
              `Сначала внимательно разберись, что именно спрашивают.\nТребования:\n${RULES_SHORT}\nЗадание:\n${task}`
            : essayPrompt(task, bg, size = wordRange(task, inPart), drafts.get(el));
        }

        // Язык ответа – по тексту задания (промпт русский, и модель иначе пишет по-русски).
        {
          const src = langSrc || '';
          const lat = (src.match(/[A-Za-z]/g) || []).length;
          const cyr = (src.match(/[А-Яа-яЁё]/g) || []).length;
          if (lat > cyr * 1.5) prompt += `\n\nIMPORTANT: write the answer ONLY in the language of the question (English if the question is in English), not in Russian.`;
          else if (cyr > lat) prompt += `\n\nВАЖНО: отвечай только на русском языке.`;
        }
        // На peer-странице на снимке видны соседние вопросы и старые ответы – они сбивают ИИ
        const response = await askGemini(prompt, 0, inPart || !!peerBg);
        if (!response || !response.ok || !response.text) {
          failMsg = failMsg || tr`ИИ не ответил: ${response?.error || tr('нет ответа')}.`;
          mine.forEach(i => { i.done = true; });
          doneN += els.length; progress(); report();
          continue;
        }
        lastModel = response.model;
        // ИИ иногда просто повторяет метку пропуска – такой ответ выбрасываем
        let answer = multi ? cleanText(response.text) : cleanText(response.text).replace(/\[?ПРОПУСК\s*\d*\]?/gi, '').trim();
        if (size) answer = await lengthen(prompt, answer, size.min);

        let answers;
        if (multi) {
          answers = els.map((_, i) => {
            const m = answer.match(new RegExp(`(?:^|\\n)\\s*\\[?(?:ПРОПУСК\\s*)?${i + 1}\\]?\\s*[:.)\\-–]\\s*(.+)`, 'i'));
            return m ? m[1].trim().replace(/^["«']|["»']$/g, '') : '';
          });
        } else answers = [answer];
        answers = answers.map(a => a.replace(/\[?ПРОПУСК\s*\d*\]?/gi, '').trim());

        // В панели над каждым ответом стоит начало вопроса, а у пропусков – еще и номер
        const title = flat(multi ? task : (els[0].tagName === 'INPUT' && fieldLabel(els[0])) || task).slice(0, 80);
        mine.forEach((item, i) => { item.title = multi ? `${i + 1}. ${title}` : title; item.text = answers[i]; });
        if (size && inPart) essays.push({ el: els[0], prompt, answer, size, item: mine[0] });

        await Promise.all(els.map((el, i) => {
          if (!answers[i]) { failMsg = failMsg || tr('ИИ ответил не на все пропуски – проверь пустые.'); mine[i].done = true; doneN++; progress(); report(); return null; }
          if (!el.isConnected) { const idx = editors.indexOf(el); editors = findEditors(); el = editors[idx]; }
          justWritten.add(el);
          return fillOne(el, mine[i]);
        }));
      }
    }));
    await fillChain;

    // Coursera проверяет длину после сохранения черновика. Если под полем все еще
    // «ответ недостаточно развернутый» – просим ИИ расширить именно этот ответ.
    const stillShort = () => essays.filter(e => e.el && e.el.isConnected && tooShort(e.el));
    if (stillShort().length) {
      setStatus(tr('Жду, пока Coursera проверит длину ответов...'));
      for (const until = Date.now() + 12000; stillShort().length && Date.now() < until;) await sleep(500);
      for (const e of stillShort()) {
        setStatus(tr('Coursera просит ответ подлиннее – дописываю...'));
        const longer = await lengthen(e.prompt, e.answer, Math.round(wordsIn(e.answer) * 1.5));
        if (longer === e.answer) continue;
        const was = e.item.ok;
        e.item.text = longer;
        e.item.ok = await fillEditor(e.el, longer).catch(() => false);
        okCount += e.item.ok - was;
        if (!e.item.ok) failMsg = failMsg || tr('Не все вставилось: ответ открыт в панели, скопируй его оттуда.');
        report();
      }
    }
    // Курсор в поле поставили мы сами, а не пользователь: иначе следующее нажатие
    // приняло бы это поле за выбранное и переписало готовый ответ.
    if (isEditable(document.activeElement) && !document.activeElement.closest('#ch-helper-panel')) document.activeElement.blur();
    lastFocusedEditor = null;
    const rest = editors.filter(el => !justWritten.has(el) && editorText(el)).length;
    if (rest && !focused) rewriteUntil = Date.now() + 30000;

    setStatus(tr`Заполнено ${okCount} из ${targets.length} полей (${lastModel || tr('ии')}).`
      + (failMsg ? ` ${failMsg}` : '')
      + (rest && !focused ? tr` Еще ${rest} были заполнены раньше – нажми снова в течение 30 с, и перепишу их.` : '')
      + (okCount ? tr(' Проверь текст перед отправкой.') : ''));
    return true;
  }

  function essayPrompt(task, bg, size, draft) {
    return `Ты отличник онлайн-курса. Ответь на ОДИН вопрос из раздела ВОПРОС.\n` +
      `Требования:\n` +
      `- отвечай только на этот вопрос и строго по делу` + (bg ? `; СПРАВКА – описание ситуации, бери из нее факты, но на другие вопросы из нее не отвечай` : '') + `;\n` +
      `- тот же язык, на котором сформулирован ВОПРОС;\n` +
      `- если просят перечислить несколько пунктов – дай ровно столько, каждый с новой строки; если показан формат («Role 1: …», «Step 1: …») – повтори его метки буквально;\n` +
      `- в каждом пункте конкретика: что делают, кто или чем, зачем это именно в этой ситуации; без общих слов и повторов; если формат просит одно предложение на пункт, можно 2–3;\n` +
      `- если перечислять не просят – связный текст с объяснением;\n` +
      `- объем от ${size.min} до ${size.max} слов` + (size.hard ? ', больше нельзя' : `; меньше ${size.min} слов форма не примет – тогда распиши каждый пункт подробнее, но не добавляй лишних пунктов`) + `;\n` +
      `- простой естественный стиль студента, без заголовков, markdown, таблиц, звездочек и вступлений вроде "Конечно";\n` +
      `- выведи только сам текст ответа.\n\n` +
      (bg ? `СПРАВКА:\n${bg}\n\n` : '') +
      `ВОПРОС:\n${task}` +
      (draft ? `\n\nВ поле уже есть короткий черновик – сохрани его мысль и дополни:\n${draft.slice(0, 2000)}` : '');
  }

  // Ответ короче минимума – один раз просим переписать длиннее
  async function lengthen(prompt, answer, min) {
    const n = wordsIn(answer);
    if (n >= min) return answer;
    const r = await askGemini(`${prompt}\n\nПрошлый вариант ответа (${n} слов – мало):\n${answer}\n\n` +
      `Перепиши его целиком: не меньше ${min} слов, те же пункты и тот же формат, но каждый раскрыт подробнее.`, 0, true);
    const t = r?.ok && r.text ? cleanText(r.text) : '';
    return wordsIn(t) > n ? t : answer;
  }

  // Весь текст задания на странице (без панели расширения)
  function pageText() {
    const root = document.querySelector('main') || document.body;
    const clone = root.cloneNode(true);
    clone.querySelectorAll('script, style, nav, #ch-helper-panel').forEach(n => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 6000);
  }

  // Контейнер вопроса, в котором лежит поле
  function questionBlockEl(el) {
    let n = el.parentElement;
    while (n && n !== document.body) {
      if (n.matches('[data-testid^="part-"], [role="group"], [role="listitem"], li')
        && (n.innerText || '').replace(/\s+/g, ' ').trim().length >= 40) return n;
      n = n.parentElement;
    }
    return null;
  }

  // Текст вопроса, где на месте полей стоят метки [ПРОПУСК N]
  function blockWithBlanks(blockEl, els) {
    if (!blockEl || blockEl === els[0]) return '';
    els.forEach((el, i) => el.setAttribute('data-ch-blank', String(i + 1)));
    try {
      const clone = blockEl.cloneNode(true);
      clone.querySelectorAll('[data-ch-blank]').forEach(n => n.replaceWith(` [ПРОПУСК ${n.getAttribute('data-ch-blank')}] `));
      clone.querySelectorAll('script, style, #ch-helper-panel').forEach(n => n.remove());
      // innerText у отсоединенного узла не работает – берем textContent
      return (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
    } finally {
      els.forEach(el => el.removeAttribute('data-ch-blank'));
    }
  }

  // ---------- Память ответов ----------

  const MEM_KEY = 'ch_quiz_memory_v1';
  const FB_WRONG = /^(incorrect|not quite|this should not be selected|you didn[’']t select all the correct answers|неправильн(?:о|ый|ая|ое)(?: ответ)?|неверн(?:о|ый)(?: ответ)?|не совсем|это не следует выбирать|вы выбрали не все правильные ответы)(\s*[.!:]|\s*$)/i;
  const FB_RIGHT = /^(correct|правильн(?:о|ый|ая|ое)(?: ответ)?|верн(?:о|ый)(?: ответ)?)(\s*[.!:]|\s*$)/i;
  const isFb = (t) => FB_WRONG.test(t) || FB_RIGHT.test(t);
  // «1 / 1 point», «Неправильный 0 / 1 point»
  const SCORE = /^(?:\p{L}+[\s:.!]*)?(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*(?:points?|балл\S*|pts?)\.?$/iu;
  const norm = (t) => (t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const hash = (str) => { let h = 5381; for (const c of str) h = ((h << 5) + h + c.codePointAt(0)) | 0; return (h >>> 0).toString(36); };

  function memLoad() {
    return new Promise((resolve) => {
      try { chrome.storage.local.get(MEM_KEY, (r) => resolve((r && r[MEM_KEY]) || {})); }
      catch (_) { resolve({}); }
    });
  }
  // Память здесь только читаем. Отправляем в background.js, что добавить (поля – в memstore.js):
  // записанная целиком, она стерла бы то, что за это время сохранили другие окна. true – записано.
  function memAdd(notes) {
    if (!notes.length) return Promise.resolve(true);
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage({ type: 'CH_MEM_NOTE', notes }, (r) => resolve(!chrome.runtime.lastError && !!r?.ok)); }
      catch (_) { resolve(false); }
    });
  }

  // Текст вопроса без номера и всего, что идет после баллов: одинаков в тесте и в результатах
  const plainQ = (t) => {
    const s = norm(t).replace(/^(\d+\s*\.\s*)?(question|вопрос)\s*\d+\s*/, '');
    const end = s.search(/\d+(\.\d+)?\s*(\/\s*\d+\s*)?(points?|балл|pts?)/);
    return (end > 0 ? s.slice(0, end) : s).trim();
  };

  // Возвращает функцию «вопрос → что о нем известно» (или null). В старых сборках результат часто попадал
  // в отдельную запись с другим ключом, поэтому ищем и по тексту вопроса, а найденное складываем.
  function memFinder(mem) {
    const all = Object.entries(mem).map(([key, m]) => {
      const raw = m.q || '';
      // Старые записи обрезаны на 120 знаках, новые – на 500: у таких сравниваем начало,
      // убрав с конца обрывок вроде «1 / 1 poi»
      const cut = raw.length === 120 || raw.length === 500;
      const text = plainQ(raw);
      return { key, m, cut, text: cut ? text.replace(/\s*\d+\s*(\/\s*\d*\s*)?(p|po|poi|poin)?$/, '') : text };
    });
    return (q) => {
      const text = plainQ(q.qText);
      const fits = ({ m, cut, text: t }) => t.length > 9 && (cut ? text.startsWith(t) : text === t) &&
        [m.right, m.last, m.bad, m.good, ...(m.wrongCombos || [])].every(l => (l || []).every(x => q.texts.includes(x)));
      const list = all.filter(r => r.key === q.key || fits(r)).map(r => r.m).sort((a, b) => (b.t || 0) - (a.t || 0));
      if (!list.length) return null;
      const union = (f) => [...new Set(list.flatMap(m => m[f] || []))];
      const sig = (c) => [...c].sort().join('¦');
      // Верный ответ, который позже оказался неверным, не берем
      const good = list.find((m, i) => m.right && !list.slice(0, i).some(n => (n.wrongCombos || []).some(c => sig(c) === sig(m.right))));
      const right = good?.right || null;
      return {
        right, last: list.find(m => m.last)?.last, good: union('good'),
        bad: union('bad').filter(t => !right?.includes(t)),
        wrongCombos: list.flatMap(m => m.wrongCombos || []).filter(c => !right || sig(c) !== sig(right))
      };
    };
  }

  // skip – элементы, чей текст не оценка (варианты «Верно» и «Неверно»)
  function feedbackIn(el, skip = []) {
    let wrong = false, right = false;
    const check = (t) => {
      t = (t || '').trim();
      if (!t || t.length > 140) return;
      if (FB_WRONG.test(t)) wrong = true;
      else if (FB_RIGHT.test(t)) right = true;
    };
    el.querySelectorAll('*').forEach(n => {
      if (skip.some(s => s.contains(n))) return;
      const a = n.getAttribute && n.getAttribute('aria-label');
      if (a) check(a);
      if (n.children.length <= 1) check(n.textContent);
    });
    return { wrong, right };
  }

  // Оценка вопроса на странице результатов. Баллы надежнее подписи: она бывает разной.
  // Неполный балл – ответ неверный: набор галочек надо менять.
  function verdict(q) {
    let best = null;
    q.wrapper.querySelectorAll('*').forEach(n => {
      if (q.options.some(o => o.contains(n))) return;
      const t = flat(n.textContent);
      const m = t.length <= 40 && t.match(SCORE);
      // Самый короткий текст: у внешнего блока к баллам приклеен номер вопроса
      if (m && (!best || t.length < best.t.length)) best = { t, got: parseFloat(m[1].replace(',', '.')), max: parseFloat(m[2].replace(',', '.')) };
    });
    if (best?.max > 0) return { wrong: best.got < best.max, right: best.got >= best.max };
    return feedbackIn(q.wrapper, q.options.filter((o, i) => isFb(q.texts[i])));
  }

  function optionText(opt) {
    const clone = opt.cloneNode(true);
    clone.querySelectorAll('*').forEach(n => {
      const t = (n.textContent || '').trim();
      if (t && t.length <= 140 && isFb(t)) n.remove();
    });
    // Пусто – значит, «Верно» или «Неверно» и есть сам вариант ответа
    return (norm(clone.innerText || clone.textContent) || norm(opt.textContent)).slice(0, 300);
  }

  function findQuestions() {
    const candidates = Array.from(
      document.querySelectorAll('[role="radiogroup"], [role="group"], .rc-FormPartsQuestion, [data-testid^="part-Submission_"], .rc-Option__input-text')
    );
    const questions = candidates.filter(el => {
      const labels = el.querySelectorAll('label, .rc-Option');
      if (labels.length < 2) return false;
      const hasInner = candidates.some(other => other !== el && el.contains(other) && other.querySelectorAll('label, .rc-Option').length >= 2);
      return !hasInner;
    });

    return questions.map((qBlock) => {
      let options = Array.from(qBlock.querySelectorAll('label, .rc-Option'));
      options = options.filter(o => !options.some(other => other !== o && other.contains(o)));
      const wrapper = qBlock.closest('[data-testid^="part-Submission_"], .rc-FormPartsQuestion, .rc-VideoQuizQuestionArea') || qBlock.parentElement || qBlock;
      const clone = wrapper.cloneNode(true);
      clone.querySelectorAll('label, input, [role="radiogroup"], [role="group"]').forEach(el => el.remove());
      const qText = (clone.innerText.trim() || wrapper.innerText.split('\n')[0]).slice(0, 1500);
      const multi = !!qBlock.querySelector('input[type="checkbox"]');
      const texts = options.map(optionText);
      const lines = [];
      const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        // Под вариантами после проверки появляется пояснение – в ключ берем только текст до них
        if (options.some(o => o.contains(node))) { if (lines.length) break; continue; }
        if (node.parentElement?.closest('script, style, #ch-helper-panel')) continue;
        const l = node.textContent.replace(/\s+/g, ' ').trim();
        if (!l) continue;
        if ((l.length <= 140 && isFb(l)) || SCORE.test(l)) continue;
        if (/^(question|вопрос)\s*\d+/i.test(l) || /^\d+\.?$/.test(l) || /^\d+(\.\d+)?\s*(\/\s*\d+\s*)?(points?|балл\S*|pts?)$/i.test(l)) continue;
        lines.push(l);
      }
      const head = lines.join(' ');
      const key = hash(norm(head).slice(0, 160) + '|' + [...texts].sort().join('¦'));
      return { options, qText, multi, texts, key, wrapper, qBlock };
    }).filter(q => q.options.length);
  }

  const isChecked = (opt) => {
    const input = opt.querySelector('input') || (opt.tagName === 'INPUT' ? opt : null);
    return !!(input && input.checked) || opt.getAttribute('aria-checked') === 'true' || opt.getAttribute('aria-pressed') === 'true';
  };

  let lastResultSig = '';
  async function scanResults() {
    const qs = findQuestions();
    if (!qs.length) return;
    const found = qs.map(q => ({ q, fb: verdict(q) })).filter(x => x.fb.wrong || x.fb.right);
    if (!found.length) return;
    const sig = found.map(x => x.q.key + (x.fb.wrong ? '0' : '1')).join(',');
    if (sig === lastResultSig) return;
    lastResultSig = sig;

    const recall = memFinder(await memLoad());
    const notes = [];
    let nRight = 0, nWrong = 0;
    for (const { q, fb } of found) {
      let chosen = q.options.map((o, i) => isChecked(o) ? q.texts[i] : null).filter(Boolean);
      if (!chosen.length) chosen = recall(q)?.last || [];
      if (!chosen.length) continue;

      const note = { key: q.key, q: q.qText.slice(0, 500), bad: [], good: [] };
      q.options.forEach((o, i) => {
        if (isFb(q.texts[i])) return;
        const f = feedbackIn(o);
        if (f.wrong && isChecked(o)) note.bad.push(q.texts[i]);
        if (f.right && isChecked(o)) note.good.push(q.texts[i]);
      });

      if (fb.wrong) {
        nWrong++;
        note.wrong = chosen;
        if (!q.multi) note.bad.push(...chosen);
      } else {
        nRight++;
        note.right = chosen;
      }
      notes.push(note);
    }
    if (!(await memAdd(notes))) { lastResultSig = ''; return; } // не записалось – повторим
    setStatus(tr`Запомнил результаты теста: верно ${nRight}, неверно ${nWrong}. В следующей попытке ошибки не повторю.`);
  }

  setInterval(() => { if (alive()) scanResults().catch(() => {}); }, 3000);

  // ---------- Quizzes ----------

  // Ответ ИИ → номера вариантов для каждого вопроса. Метки T1, T2… вместо простых номеров:
  // в тексте вопроса бывает свое «Question 2», и ИИ отвечал под ним, а не под нашим номером.
  function parseAnswers(text, qs) {
    const out = qs.map(() => new Set());
    const lines = (text || '').replace(/[*`_]/g, '').split('\n').map(l => l.trim()).filter(Boolean);

    const leading = (q, s) => {
      const m = s.match(/^[[(]?\s*(\d+(?:\s*(?:,|;|и|and|&)\s*\d+)*)(?![\d.]*\d)/i);
      const idx = m ? m[1].match(/\d+/g).map(Number) : [];
      return idx.length && idx.every(i => i < q.options.length) ? idx : null;
    };
    const pick = (q, s) => {
      const list = leading(q, s);
      const own = s.match(/^\d+\s*[:.)]\s*(.+)$/);
      // «2: 0, 3» – номер вопроса и варианты; «0: Текст варианта» – сам вариант
      const inner = own && leading(q, own[1]);
      if (inner) return inner;
      if (list) return list;
      const said = letters(s);
      const hits = q.texts.map((t, i) => [letters(t), i]).filter(([t]) => t && (t === said || (t.length > 3 && said.includes(t))));
      const exact = hits.filter(([t]) => t === said);
      // «Неверно» содержит «верно»: вариант внутри другого совпавшего не считаем
      const byText = exact.length ? exact : hits.filter(([t]) => !hits.some(([o]) => o !== t && o.includes(t)));
      if (byText.length) return byText.map(([, i]) => i);
      const abc = s.match(/^[[(]?\s*([A-H](?:\s*[,;]\s*[A-H])*)\s*[\])]?\.?$/);
      return abc ? abc[1].match(/[A-H]/g).map(c => c.charCodeAt(0) - 65).filter(i => i < q.options.length) : [];
    };

    let cur = qs.length === 1 ? 0 : -1;
    const loose = [];
    for (const line of lines) {
      const m = line.match(/^\D{0,12}?[TТ]\s*(\d+)(?!\d)[^:.)\-–—]*[:.)\-–—]*\s*(.*)$/i);
      if (m && qs[m[1] - 1]) { cur = m[1] - 1; if (m[2]) pick(qs[cur], m[2]).forEach(i => out[cur].add(i)); }
      else if (cur >= 0) pick(qs[cur], line.replace(/^(?:вопрос|question|ответы?|answers?)(?!\p{L})[^:]*:\s*/iu, '')).forEach(i => out[cur].add(i));
      else loose.push(line);
    }
    // Меток нет совсем, но строк ровно столько, сколько вопросов, – ответы идут по порядку
    if (cur < 0 && loose.length === qs.length) loose.forEach((l, k) => pick(qs[k], l).forEach(i => out[k].add(i)));
    return out.map(s => [...s]);
  }

  async function solveInCurrentDocument() {
    const parsed = findQuestions();
    if (!parsed.length) return false;

    const recall = memFinder(await memLoad());
    const known = [];
    const toAsk = [];
    parsed.forEach(q => {
      const m = q._mem = recall(q);
      const idx = m?.right ? m.right.map(t => q.texts.indexOf(t)) : [];
      if (m?.right && idx.length && idx.every(i => i >= 0)) known.push({ q, idx });
      else toAsk.push(q);
    });

    const press = (opt, on) => {
      const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      const input = opt.querySelector('input');
      click(opt);
      if (input && input.checked !== on) click(input);
    };
    const select = (q, indices) => {
      // Галочки от прошлого решения снимаем, иначе они смешаются с новым ответом
      if (q.multi && indices.length) q.options.forEach((opt, i) => { if (!indices.includes(i) && isChecked(opt)) press(opt, false); });
      indices.forEach(idx => {
        const opt = q.options[idx];
        if (opt && !isChecked(opt)) press(opt, true);
      });
    };
    const notes = [];
    const remember = (q, indices) => notes.push({
      key: q.key, q: q.qText.slice(0, 500), last: indices.map(i => q.texts[i]).filter(Boolean), multi: q.multi
    });

    known.forEach(({ q, idx }) => { select(q, idx); remember(q, idx); });
    await memAdd(notes.splice(0)); // до вопроса к ИИ: он может думать минуты

    let answered = known.length;
    let model = '';
    let odd = ''; // ответ ИИ, который не удалось разобрать
    // Второй круг – только для вопросов, на которые ИИ не ответил или ответил непонятно
    for (let round = 0; round < 2; round++) {
      const ask = toAsk.filter(q => !q._done);
      if (!ask.length) break;
      const body = ask.map((q, i) => {
        const m = q._mem;
        let notes = '';
        if (m) {
          const bad = m.bad.map(t => q.texts.indexOf(t)).filter(i => i >= 0);
          const good = m.good.map(t => q.texts.indexOf(t)).filter(i => i >= 0);
          const combos = m.wrongCombos
            .map(c => c.map(t => q.texts.indexOf(t)))
            .filter(c => c.length && c.every(i => i >= 0));
          if (bad.length) notes += `\nУЖЕ ПРОВЕРЕНО – НЕВЕРНО: варианты ${bad.join(', ')}. Их не выбирай.`;
          if (good.length) notes += `\nТочно верные варианты (оставь их): ${good.join(', ')}.`;
          if (q.multi && combos.length) notes += `\nЭти наборы ответов уже были неверными: ${combos.map(c => '[' + c.join(', ') + ']').join('; ')}. Выбери другой набор.`;
        }
        return `=== Метка T${i + 1}${q.multi ? ' (несколько правильных)' : ' (один правильный)'} ===\n${q.qText}\nВарианты:\n` +
          q.options.map((opt, idx) => `${idx}: ${opt.innerText.trim()}`).join('\n') + notes;
      }).join('\n\n');

      const prompt =
        `Реши тест. Для каждого вопроса выведи одну строку в формате "метка: индексы_вариантов".\n` +
        `Метка – это T1, T2 и так далее из заголовка «=== Метка ... ===». Номера вроде «Question 5» внутри текста вопроса – не метки.\n` +
        `Если у вопроса указано, что какие-то варианты уже неверные, – обязательно выбери другой вариант.\n` +
        `Пример:\nT1: 2\nT2: 0, 3\nНичего кроме этих строк не пиши.\n\n${body}`;

      const memNote = known.length ? tr` (${known.length} уже знаю из памяти)` : '';
      setStatus((round ? tr('Переспрашиваю. ') : '') + tr`Вопросов: ${parsed.length}${memNote}. Спрашиваю ИИ про ${ask.length}...` + (settings.level >= 2 ? tr(' Умный режим может думать до 1-2 мин.') : ''));

      const response = await askGemini(prompt, 1024);
      if (!response || !response.ok) {
        if (round) break; // первый круг уже что-то отметил – покажем итог
        setStatus(tr`Ошибка API: ${response?.error || tr('нет ответа')}`);
        return true;
      }
      model = response.model || 'gemini';

      const picked = parseAnswers(response.text, ask);
      odd = picked.some(p => !p.length) ? response.text : '';
      ask.forEach((q, n) => {
        let indices = picked[n];
        if (!indices.length) return;
        const m = q._mem;
        if (m) {
          const isBad = (i) => m.bad.includes(q.texts[i]);
          if (!q.multi) {
            if (!indices.length || isBad(indices[0])) {
              const alt = q.texts.findIndex((t, i) => !isBad(i));
              indices = alt >= 0 ? [alt] : indices;
            } else indices = [indices[0]];
          } else {
            indices = indices.filter(i => !isBad(i));
            m.good.forEach(t => { const i = q.texts.indexOf(t); if (i >= 0 && !indices.includes(i)) indices.push(i); });
            const tried = new Set(m.wrongCombos.map(c => c.join('¦')));
            const sig = (idx) => idx.map(i => q.texts[i]).sort().join('¦');
            if (tried.has(sig(indices)) || !indices.length) {
              const n = Math.min(q.options.length, 10);
              const goodIdx = m.good.map(t => q.texts.indexOf(t)).filter(i => i >= 0);
              const want = new Set(indices);
              let best = null, bestDist = Infinity;
              for (let mask = 1; mask < (1 << n); mask++) {
                const idx = [];
                for (let i = 0; i < n; i++) if (mask & (1 << i)) idx.push(i);
                if (idx.some(isBad) || goodIdx.some(g => !idx.includes(g)) || tried.has(sig(idx))) continue;
                const dist = idx.filter(i => !want.has(i)).length + [...want].filter(i => !idx.includes(i)).length;
                if (dist < bestDist) { best = idx; bestDist = dist; }
              }
              if (best) indices = best;
            }
          }
        }
        select(q, indices);
        remember(q, indices);
        q._done = true;
        if (indices.length) answered++;
      });
      await memAdd(notes.splice(0));
    }

    lastResultSig = '';
    if (answered < parsed.length && odd) {
      setStatus(tr`Отмечено ${answered}/${parsed.length}. Остальное ИИ ответил непонятно: «${flat(odd).slice(0, 120)}». Нажми еще раз или подними уровень ИИ.`);
      return true;
    }
    setStatus(tr`Отмечено ${answered}/${parsed.length}` + (model ? ` (${model})` : '') +
      (known.length ? tr`, из памяти: ${known.length}` : '') + tr('. Проверь галочки.'));
    if (answered && parsed.some(q => q.wrapper.matches?.('.rc-VideoQuizQuestionArea'))) await finishVideoQuiz();
    return true;
  }

  // ---------- Отправка теста и работы ----------
  // Вызывают только кнопки «Отправить тест» и «Отправить ответ»: ИИ и автоскип сюда не ходят.

  const SUBMIT_RE = /^(submit|отправить|сдать)( (my |the )?(quiz|test|exam|assignment|assessment|answers?|work)| (тест|экзамен|задание|работу|ответы?|на проверку))?( for (review|grading))?$/i;
  const CONFIRM_RE = /^(confirm|yes|yes, submit|подтвердить|да|да, отправить)$/i;
  // Coursera предупреждает о пропусках – решать пользователю, не подтверждаем
  const MISSING_RE = /missing|invalid|unanswered|incomplete|haven.t answered|без ответа|не ответил|пропущен|не заполнен/i;
  const HONOR_RE = /honor code|my own|understand|agree|кодекс\S* чести|понимаю|соглас|собственн|самостоятельн/i;
  const WORK_PART = '[data-testid^="part-Submission_"], .rc-FormPartsQuestion, ' + PEER_PART;

  // Просто «Отправить» сюда не входит: так по-русски подписан и обычный Submit
  const SEND_RE = /^send$|\bsend (a |the |your )?message\b|отправить (ваше )?сообщение/i;

  const onPage = (el) => !el.closest('#ch-helper-panel') && el.getClientRects().length > 0;
  const pageButtons = () => Array.from(document.querySelectorAll('button')).filter(onPage);
  const says = (b, re) => re.test(flat(b.innerText)) || re.test(flat(b.getAttribute('aria-label')));

  // Кнопка отправки всей работы. Вопрос посреди видео отправляет finishVideoQuiz().
  function findSubmit(last) {
    const list = pageButtons().filter(b => !videoQuizDialog()?.contains(b)
      && (b.dataset.testid === 'submit-button' || says(b, SUBMIT_RE)));
    return list.find(b => b.dataset.testid === 'submit-button')
      // Несколько «Submit» – наша та, что после последнего вопроса или поля
      || list.find(b => last && last.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) || list[0] || null;
  }

  // Галочки «I understand that submitting work that isn't my own…». Варианты ответов сюда попасть не должны.
  function honorBoxes(qs) {
    const boxes = Array.from(document.querySelectorAll('input[type="checkbox"]'))
      .filter(c => onPage(c) && !c.closest(WORK_PART) && !qs.some(q => q.qBlock.contains(c)));
    const named = boxes.filter(c => /agreement|honou?r/i.test([c.id, c.name, c.dataset.testid, c.closest('[data-testid]')?.dataset.testid].join(' ')));
    return named.length ? named : boxes.filter(c => {
      let n = c.labels?.[0] || c.parentElement;
      for (let i = 0; i < 3 && n && !flat(n.textContent); i++) n = n.parentElement;
      return n && !n.querySelector('button') && HONOR_RE.test(flat(n.textContent).slice(0, 600));
    });
  }

  // Подпись кнопки: у значка без текста она бывает в aria-label, aria-labelledby, title или внутри <svg>
  const buttonNames = (b) => [b.innerText, b.getAttribute('aria-label'), b.title, b.textContent, b.value,
    ...(b.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => id && document.getElementById(id)?.textContent),
    b.querySelector('[aria-label]')?.getAttribute('aria-label')].map(flat).filter(t => t && t.length <= 60);

  // Dialogue: от каждой кнопки «Send message» идем вверх до ближайшего поля – это ее поле.
  function findChats() {
    const editors = allEditors(), chats = new Map();
    const btns = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
      .filter(b => onPage(b) && buttonNames(b).some(t => SEND_RE.test(t)));
    for (const btn of btns) {
      for (let n = btn.parentElement; n; n = n.parentElement) {
        const near = editors.filter(el => n.contains(el));
        if (!near.length) continue;
        if (near.length === 1 && !chats.has(near[0])) chats.set(near[0], btn);
        break; // полей несколько – чья кнопка, непонятно
      }
    }
    return chats;
  }

  async function sendMessage(field) {
    const text = editorText(field), path = location.pathname;
    if (!text) { setStatus(tr('Не отправил: поле сообщения пустое.')); return; }
    const btn = await waitFor(() => { const b = findChats().get(field); return b && !isBlocked(b) ? b : null; }, 5000);
    if (!alive() || location.pathname !== path) return;
    if (!btn) { setStatus(tr('Не отправил: кнопка отправки не включилась. Проверь, все ли заполнено.')); return; }
    btn.click();
    // Отправленное сообщение уходит из поля
    const sent = await waitFor(() => !field.isConnected || editorText(field) !== text, 6000);
    setStatus(sent ? tr('Сообщение отправлено.') : tr('Нажал отправку, но подтверждения не вижу. Проверь страницу.'));
  }

  // Что видно на странице – чтобы по строке в панели было понятно, почему кнопка не нашлась
  function submitHint() {
    const names = pageButtons().map(b => buttonNames(b)[0] || '').filter(t => /send|submit|post|reply|отправ|сдать|ответ/i.test(t));
    return tr`Вижу полей: ${allEditors().length}, фреймов: ${document.querySelectorAll('iframe').length}, похожие кнопки: ${[...new Set(names)].slice(0, 4).map(t => '«' + t.slice(0, 30) + '»').join(', ') || '–'}.`;
  }

  let submitBusy = false;
  // false – в этом документе отправлять нечего
  async function submitWork(seen = () => {}) {
    const qs = findQuestions().filter(q => !videoQuizDialog()?.contains(q.wrapper));
    const editors = findEditors(), inParts = editors.filter(el => el.closest(WORK_PART));
    const fields = inParts.length || qs.length ? inParts : editors; // рядом с тестом бывает поле поиска
    const last = [...qs.map(q => q.qBlock), ...fields]
      .reduce((a, b) => (a && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING ? a : b), null);
    // Рядом с заданием бывает чат помощника Coach. Если на странице есть и другие поля, чат берем
    // только когда писали именно в него: мы – кнопкой «Написать ответ» – или сам пользователь.
    const pairs = qs.length ? [] : [...findChats().keys()];
    const chats = pairs.filter(el => justWritten.has(el) || el === lastFocusedEditor || fields.every(f => pairs.includes(f)));
    const submit = last && findSubmit(last);
    if (!chats.length && !submit) return false;
    seen();
    if (submitBusy) return true;
    submitBusy = true;
    try {
      if (chats.length && !(submit && fields.some(f => !pairs.includes(f)))) {
        // Чатов несколько – берем тот, куда писали мы
        const chat = chats.length === 1 ? chats[0] : chats.find(el => justWritten.has(el) && editorText(el));
        if (chat) await sendMessage(chat);
        else setStatus(tr('Не отправил: на странице несколько чатов. Отправь сообщение сам.'));
        return true;
      }
      const blank = qs.filter(q => !q.options.some(isChecked) && !q.qBlock.querySelector('input:checked')).length
        + fields.filter(el => !editorText(el)).length;
      if (blank) { setStatus(tr`Не отправил: без ответа осталось ${blank}. Заполни или отправь сам.`); return true; }

      const path = location.pathname;
      const boxes = honorBoxes(qs);
      if (boxes.length > 1) { setStatus(tr('Не отправил: на странице несколько галочек. Поставь нужную и отправь сам.')); return true; }
      const box = boxes[0];
      if (box && !box.checked) {
        box.click();
        await sleep(300);
        if (box.isConnected && !box.checked) { setStatus(tr('Не отправил: галочка под работой не ставится. Поставь ее сам и нажми еще раз.')); return true; }
      }
      const btn = await waitFor(() => { const b = findSubmit(last); return b && !isBlocked(b) ? b : null; }, 5000);
      if (!alive() || location.pathname !== path) return true;
      if (!btn) { setStatus(tr('Не отправил: кнопка отправки не включилась. Проверь, все ли заполнено.')); return true; }

      const DIALOG = '[role="dialog"], [role="alertdialog"]';
      const oldBtns = new Set(pageButtons());
      const oldDialogs = new Set(document.querySelectorAll(DIALOG));
      const newDialog = () => Array.from(document.querySelectorAll(DIALOG)).find(d => !oldDialogs.has(d) && onPage(d));
      setStatus(tr('Отправляю...'));
      btn.click();
      // Coursera может переспросить в своем окне – подтверждаем один раз
      let confirmed = false, gone = 0;
      for (const start = Date.now(); Date.now() - start < 12000 && gone < 3;) {
        await sleep(300);
        if (!alive()) return true;
        if (location.pathname !== path) { gone = 3; break; }
        const d = newDialog();
        if (d) {
          gone = 0;
          if (MISSING_RE.test(flat(d.textContent))) break;
          const ok = !confirmed && pageButtons().find(b => !oldBtns.has(b) && d.contains(b) && !isBlocked(b)
            && (b.dataset.testid === 'dialog-submit-button' || says(b, SUBMIT_RE) || says(b, CONFIRM_RE)));
          if (ok) { confirmed = true; ok.click(); }
          continue;
        }
        const cur = findSubmit(last); // другая старая кнопка «Submit» на странице – не наша
        gone = cur && (cur === btn || !oldBtns.has(cur)) ? 0 : gone + 1;
      }
      setStatus(gone >= 3 ? tr('Отправлено. Проверь результат на странице.')
        : newDialog() ? tr('Coursera спрашивает что-то перед отправкой – ответь в ее окне.')
        : tr('Нажал отправку, но подтверждения не вижу. Проверь страницу.'));
      return true;
    } finally { submitBusy = false; }
  }
})();