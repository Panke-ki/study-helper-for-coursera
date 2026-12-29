// Память ответов на тесты. Подключается в background.js и на странице memory.html.
//
// Менять ее можно только отсюда: каждое изменение под общим замком читает свежую память и
// правит свои записи, поэтому окна не стирают ответы друг друга. content.js память только
// читает, а изменения присылает сообщением CH_MEM_NOTE.
const MemStore = (() => {
  const KEY = 'ch_quiz_memory_v1';
  const LIMIT = 3000; // вопросов; самые старые удаляем
  const locked = (fn) => navigator.locks.request('ch_memory', fn);
  const read = async () => (await chrome.storage.local.get(KEY))[KEY] || {};

  // fn меняет переданную память; если она бросит ошибку, ничего не запишется.
  // Возвращает, сколько старых записей удалено.
  const change = (fn) => locked(async () => {
    const mem = await read();
    await fn(mem);
    const keys = Object.keys(mem);
    const extra = keys.sort((a, b) => (mem[a].t || 0) - (mem[b].t || 0)).slice(0, Math.max(0, keys.length - LIMIT));
    extra.forEach((k) => delete mem[k]);
    await chrome.storage.local.set({ [KEY]: mem });
    return extra.length;
  });

  const same = (a, b) => a.join('¦') === b.join('¦');
  const add = (list, items) => { for (const t of items || []) if (!list.includes(t)) list.push(t); };

  // Что узнали об одном вопросе. Кроме key, все поля необязательны:
  //   q – текст; last – что отметили; multi – можно ли выбрать несколько;
  //   bad, good – неверные и верные варианты; wrong – неверный набор; right – верный.
  function apply(mem, { key, q, last, multi, bad, good, wrong, right }) {
    const m = Object.hasOwn(mem, key) ? mem[key] : (mem[key] = { q: '', wrongCombos: [], bad: [], good: [] });
    if (q && q.length > (m.q || '').length) m.q = q;
    if (last) m.last = last;
    if (typeof multi === 'boolean') m.multi = multi;
    add(m.bad, bad);
    add(m.good, good);
    if (wrong?.length) {
      const combo = [...wrong].sort();
      if (!m.wrongCombos.some((c) => same(c, combo))) m.wrongCombos.push(combo);
      if (m.right && same(m.right, combo)) m.right = null;
    }
    if (right?.length) m.right = [...right].sort();
    m.t = Date.now();
  }

  return {
    KEY, LIMIT, read, change,
    note: (notes) => change((mem) => notes.forEach((n) => apply(mem, n))),
    clear: () => locked(() => chrome.storage.local.remove(KEY))
  };
})();
