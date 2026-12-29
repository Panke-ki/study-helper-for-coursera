// Просмотр, экспорт и резервная копия памяти ответов. Читает и меняет ее через memstore.js.
const GROUPS = [['right', 'Верные'], ['wrong', 'С ошибками'], ['open', 'Без результата']];
const $ = (id) => document.getElementById(id);
const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
const date = (t) => t ? new Date(t).toLocaleString(Lang.locale(), { dateStyle: 'short', timeStyle: 'short' }) : tr('неизвестно');

// Верные и с ошибками считаются так же, как счетчик в панели (renderMem в content.js)
const groupOf = (m) => m.right ? 'right' : (m.wrongCombos || []).length ? 'wrong' : 'open';

// Одни и те же разделы для страницы и для файла: [заголовок, строки]
function parts(m) {
  const combos = (m.wrongCombos || []).map(c => c.map(flat).join(' + '));
  const out = [];
  if (m.right) out.push([tr('Верный ответ'), m.right.map(flat)]);
  else if (m.good?.length) out.push([tr('Точно верные варианты'), m.good.map(flat)]);
  const wrong = [...new Set([...(m.bad || []).map(flat), ...combos])];
  if (wrong.length) out.push([tr('Неверные ответы (через «+» – выбранные вместе)'), wrong]);
  if (groupOf(m) === 'open' && m.last?.length) out.push([tr('Отмечено, результат неизвестен'), m.last.map(flat)]);
  return out;
}

let items = [];

async function load() {
  const mem = await MemStore.read();
  items = Object.values(mem).sort((a, b) => (b.t || 0) - (a.t || 0));
  const now = $('group').value || 'all';
  $('group').replaceChildren(...[['all', tr('Все')], ...GROUPS].map(([id, name]) =>
    new Option(`${tr(name)} (${id === 'all' ? items.length : items.filter(m => groupOf(m) === id).length})`, id)));
  $('group').value = now;
  $('export').disabled = $('save').disabled = $('clear').disabled = !items.length;
  render();
}

function render() {
  const want = flat($('find').value).toLowerCase();
  const group = $('group').value;
  const shown = items.filter(m => (group === 'all' || groupOf(m) === group) &&
    (!want || flat([m.q, ...parts(m).flatMap(p => p[1])].join(' ')).toLowerCase().includes(want)));
  $('count').textContent = items.length ? tr`Показано ${shown.length} из ${items.length}` : tr('Пока пусто. Ответы появятся после того, как расширение решит тест или увидит его результаты.');
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };
  $('list').replaceChildren(...shown.map((m) => {
    const box = el('article');
    box.append(el('h2', flat(m.q) || tr('Вопрос без текста')), el('div', `${tr(GROUPS.find(g => g[0] === groupOf(m))[1])} · ${date(m.t)}`, 'soft'));
    for (const [title, lines] of parts(m)) {
      const ul = el('ul');
      ul.append(...lines.map(l => el('li', l)));
      box.append(el('p', title + ':'), ul);
    }
    return box;
  }));
}

function toText() {
  const out = [tr('ПАМЯТЬ ОТВЕТОВ – Study Helper for Coursera'), tr`Выгружено: ${date(Date.now())}`, tr`Всего вопросов: ${items.length}`];
  for (const [id, name] of GROUPS) {
    const list = items.filter(m => groupOf(m) === id);
    if (!list.length) continue;
    out.push('', '='.repeat(60), `${tr(name).toUpperCase()}: ${list.length}`, '='.repeat(60));
    list.forEach((m, i) => {
      out.push('', `${i + 1}. ${flat(m.q) || tr('Вопрос без текста')}`, tr`   Дата: ${date(m.t)}`);
      for (const [title, lines] of parts(m)) out.push(`   ${title}:`, ...lines.map(l => `     - ${l}`));
    });
  }
  return out.join('\r\n') + '\r\n';
}

$('find').addEventListener('input', render);
$('group').addEventListener('change', render);
function download(text, name, ext, type) {
  const d = new Date(), two = (n) => String(n).padStart(2, '0');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = `${name}-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------- Резервная копия ----------
const APP = 'study-helper-memory', FORMAT = 1;

// Файл мог быть изменен вручную: берем только известные поля нужного типа. null – запись негодная
function cleanRecord(m) {
  if (!m || typeof m !== 'object' || typeof m.q !== 'string') return null;
  const list = (a) => Array.isArray(a) ? a.filter(x => typeof x === 'string').map(x => x.slice(0, 300)) : [];
  const out = {
    q: m.q.slice(0, 500), bad: list(m.bad), good: list(m.good),
    wrongCombos: (Array.isArray(m.wrongCombos) ? m.wrongCombos : []).map(list).filter(c => c.length)
  };
  if (list(m.right).length) out.right = list(m.right);
  if (list(m.last).length) out.last = list(m.last);
  if (typeof m.multi === 'boolean') out.multi = m.multi;
  if (Number.isFinite(m.t) && m.t > 0) out.t = Math.min(m.t, Date.now());
  return out;
}

const sig = (c) => [...c].sort().join('¦');

// Один вопрос есть и здесь, и в копии: списки складываем, в остальном верим более свежей записи
function mergeRecord(a, b) {
  const [fresh, old] = (b.t || 0) > (a.t || 0) ? [b, a] : [a, b];
  const union = (x, y) => [...new Set([...(x || []), ...(y || [])])];
  const out = { ...old, ...fresh, bad: union(fresh.bad, old.bad), good: union(fresh.good, old.good) };
  if ((old.q || '').length > (fresh.q || '').length) out.q = old.q;
  out.wrongCombos = [...new Map([...(fresh.wrongCombos || []), ...(old.wrongCombos || [])].map(c => [sig(c), c])).values()];
  // Старый «верный» ответ не возвращаем, если позже он оказался неверным
  const failed = new Set((fresh.wrongCombos || []).map(sig));
  out.right = fresh.right || (old.right && !failed.has(sig(old.right)) ? old.right : null);
  if (out.right) out.wrongCombos = out.wrongCombos.filter(c => sig(c) !== sig(out.right));
  return out;
}

async function restore(file) {
  if (file.size > 30e6) throw new Error(tr('файл слишком большой'));
  let data;
  try { data = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); } catch (_) { throw new Error(tr('это не файл .json или он поврежден')); }
  if (data?.app !== APP || !data.memory || typeof data.memory !== 'object') throw new Error(tr('это не копия памяти ответов'));
  if (data.format !== FORMAT) throw new Error(tr('копия сделана в другой версии расширения, обновите его'));
  let added = 0, merged = 0, skipped = 0;
  const removed = await MemStore.change((mem) => {
    for (const [key, raw] of Object.entries(data.memory)) {
      // mark… – записи старых сборок, их копии тоже загружаем
      const m = /^(mark)?[0-9a-z]{1,7}$/.test(key) ? cleanRecord(raw) : null;
      if (!m) skipped++;
      else if (Object.hasOwn(mem, key)) { mem[key] = mergeRecord(mem[key], m); merged++; }
      else { mem[key] = m; added++; }
    }
    if (!added && !merged) throw new Error(tr('в копии нет подходящих записей'));
  });
  return tr`Копия загружена. Новых вопросов: ${added}, уже были здесь: ${merged}.` +
    (skipped ? tr` Пропущено поврежденных записей: ${skipped}.` : '') +
    (removed ? tr` Хранится не больше ${MemStore.LIMIT} вопросов, самые старые удалены: ${removed}.` : '');
}

const say = (text, bad) => { $('msg').textContent = text; $('msg').classList.toggle('bad', !!bad); };

// \uFEFF – чтобы любой редактор Windows узнал UTF-8
$('export').addEventListener('click', () => download('\uFEFF' + toText(), tr('pamyat-otvetov'), 'txt', 'text/plain;charset=utf-8'));
$('save').addEventListener('click', async () => {
  const memory = await MemStore.read();
  download(JSON.stringify({ app: APP, format: FORMAT, saved: new Date().toISOString(), memory }, null, 2), tr('kopiya-pamyati'), 'json', 'application/json');
});
$('clear').addEventListener('click', async () => {
  if (!confirm(tr`Удалить все запомненные ответы (${items.length})? Вернуть их можно будет только из копии .json.`)) return;
  await MemStore.clear();
  say(tr('Память ответов очищена.'));
});
$('restore').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async () => {
  const file = $('file').files[0];
  if (!file) return;
  try { say(await restore(file)); } catch (err) { say(tr`Не удалось загрузить: ${err.message}.`, true); }
  $('file').value = ''; // чтобы тот же файл можно было выбрать снова
});
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[MemStore.KEY]) load(); });
// Переводит страницу сейчас и при каждой смене языка
Lang.watch(document.documentElement, load);
