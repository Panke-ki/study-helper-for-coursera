// Страница настроек: единственное место, где вводятся ключи ИИ.
// Id совпадают с PROVIDERS в background.js и IDS в keystore.js.
const SERVICES = [
  { id: 'gemini', title: 'Gemini', url: 'https://aistudio.google.com/apikey' },
  { id: 'groq', title: 'Groq', url: 'https://console.groq.com/keys' },
  { id: 'cerebras', title: 'Cerebras', url: 'https://cloud.cerebras.ai' },
  { id: 'openrouter', title: 'OpenRouter', url: 'https://openrouter.ai/settings/keys' },
  { id: 'mistral', title: 'Mistral', url: 'https://console.mistral.ai/api-keys' },
  { id: 'sambanova', title: 'SambaNova', url: 'https://cloud.sambanova.ai/apis' },
  { id: 'nvidia', title: 'NVIDIA', url: 'https://build.nvidia.com/settings/api-keys' },
  { id: 'huggingface', title: 'HuggingFace', url: 'https://huggingface.co/settings/tokens' },
  { id: 'cohere', title: 'Cohere', url: 'https://dashboard.cohere.com/api-keys' }
];

function make(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

function row({ id, title, url }) {
  const state = make('span', { className: 'state' });
  const input = make('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'Вставь ключ' });
  input.setAttribute('aria-label', tr('Ключ ') + title);
  const del = make('button', { type: 'button', textContent: 'Удалить' });
  const allow = make('button', { type: 'button', textContent: 'Разрешить доступ' });
  const form = make('form', { id: 'svc-' + id },
    make('div', { className: 'head' }, make('strong', { textContent: title }), state,
      make('a', { href: url, target: '_blank', rel: 'noopener', textContent: 'Получить ключ', className: 'ext' })),
    make('div', { className: 'row' }, input, make('button', { textContent: 'Сохранить' }), allow, del));

  const show = (text, kind = '') => { state.textContent = text; state.className = 'state ' + kind; };
  const render = (keys, granted) => {
    const saved = !!keys[id], ok = granted.has(id);
    show(!saved ? tr('не задан') : ok ? tr('сохранен') : tr('сохранен, но нет доступа к сервису'), !saved ? '' : ok ? 'on' : 'bad');
    del.hidden = !saved;
    allow.hidden = !saved || ok;
  };
  const failed = (err) => show(tr('ошибка: ') + err.message, 'bad');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const key = input.value.trim();
    if (!key) return;
    // request – первым: браузер принимает его только сразу после нажатия
    Access.request([id]).then(async (ok) => {
      if (!ok) return show(tr('ключ не сохранен: доступ к сервису не разрешен'), 'bad');
      await KeyStore.write(id, key);
      input.value = '';
      await refresh();
    }).catch(failed);
  });
  allow.addEventListener('click', () => { Access.request([id]).then(refresh).catch(failed); });
  del.addEventListener('click', () => { KeyStore.write(id, '').then(() => Access.drop([id])).then(refresh).catch(failed); });
  return { form, render };
}

// ---------- Мастер-пароль ----------
const MIN_PASSWORD = 8;
const $ = (id) => document.getElementById(id);
const rows = SERVICES.map(row);
$('list').append(...rows.map((r) => r.form));

let noAccess = []; // сервисы, у которых ключ есть, а доступа нет (после обновления)

async function refresh() {
  const [agreed, granted] = await Promise.all([Access.agreed(), Access.granted()]);
  renderConsent(agreed);
  const state = await KeyStore.state();
  // Закрыто – read() вернет null; пароль могли закрыть и между двумя вызовами
  const keys = state === 'locked' ? null : await KeyStore.read();
  const shown = keys ? state : 'locked';
  for (const el of document.querySelectorAll('[data-when]')) el.hidden = !el.dataset.when.split(' ').includes(shown);
  $('list').hidden = !keys;
  noAccess = keys ? Access.ids.filter((id) => keys[id] && !granted.has(id)) : [];
  if (keys) rows.forEach((r) => r.render(keys, granted));
}

// ---------- Согласие ----------
let consentShown = null;
function renderConsent(agreed) {
  $('consent-state').textContent = agreed ? tr('согласие дано') : tr('нужно согласие');
  $('consent-state').className = 'state ' + (agreed ? 'on' : 'bad');
  $('consent-yes').hidden = agreed;
  $('consent-no').hidden = !agreed;
  $('consent-need').hidden = agreed;
  // Раскрываем и сворачиваем только при смене, чтобы не мешать читать
  if (agreed !== consentShown) $('consent').querySelector('details').open = !agreed;
  consentShown = agreed;
}
const consentFailed = (err) => { $('consent-msg').textContent = tr('Ошибка: ') + err.message; };
$('consent-yes').addEventListener('click', () => {
  // Ключи со старой версии: доступ к их сервисам просим сразу, одним окном
  const access = noAccess.length ? Access.request(noAccess) : Promise.resolve(true);
  Access.agree().then(() => access).then(refresh)
    .then(() => { $('consent-msg').textContent = tr('Согласие сохранено.'); }).catch(consentFailed);
});
$('consent-no').addEventListener('click', () => {
  Access.withdraw().then(refresh)
    .then(() => { $('consent-msg').textContent = tr('Согласие отозвано, функции ИИ и запуск лабораторных выключены. Ключи остались в браузере.'); }).catch(consentFailed);
});

const say = (text, bad = false) => { $('pw-msg').textContent = text; $('pw-msg').classList.toggle('bad', bad); };

// Форма с паролем: на время работы кнопка занята, поля после успеха очищаются
function passwordForm(formId, done, action) {
  const form = $(formId);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputs = [...form.querySelectorAll('input')];
    const button = form.querySelector('button');
    button.disabled = true;
    say(tr('Проверяю…'));
    try {
      await action(...inputs.map((i) => i.value));
      inputs.forEach((i) => { i.value = ''; });
      form.closest('details')?.removeAttribute('open');
      await refresh();
      say(tr(done));
    } catch (err) { say(tr('Ошибка: ') + err.message, true); }
    finally { button.disabled = false; }
  });
}

passwordForm('pw-enable', 'Мастер-пароль включен, ключи зашифрованы.', (password, again) => {
  if (password.length < MIN_PASSWORD) throw new Error(tr`пароль короче ${MIN_PASSWORD} символов`);
  if (password !== again) throw new Error(tr('пароли не совпадают'));
  return KeyStore.enable(password);
});
passwordForm('pw-unlock', 'Ключи открыты до закрытия браузера.', (password) => KeyStore.unlock(password));
passwordForm('pw-disable', 'Мастер-пароль выключен, ключи хранятся без шифрования.', (password) => KeyStore.disable(password));

$('pw-lock').addEventListener('click', () => {
  KeyStore.lock().then(refresh).then(() => say(tr('Ключи закрыты.'))).catch((err) => say(tr('Ошибка: ') + err.message, true));
});
$('pw-reset').addEventListener('click', () => {
  if (!window.confirm(tr('Удалить все сохраненные ключи ИИ и мастер-пароль? Ключи придется вставить заново.'))) return;
  KeyStore.reset().then(() => Access.drop(Access.ids)).then(refresh).then(() => say(tr('Ключи и мастер-пароль удалены.'))).catch((err) => say(tr('Ошибка: ') + err.message, true));
});

// Ключи могли измениться в другой вкладке или перенестись со старой версии
for (const store of [KeyStore, Access]) store.onChange(() => { refresh().catch((err) => say(tr('Ошибка: ') + err.message, true)); });
$('lang').addEventListener('change', () => Lang.set($('lang').value));
// Переводит страницу сейчас и при каждой смене языка
Lang.watch(document.documentElement, () => {
  $('lang').value = Lang.choice();
  refresh().catch((err) => say(tr('Ошибка: ') + err.message, true));
});
