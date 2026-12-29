// Хранилище ключей ИИ. Подключается и в background.js, и на странице настроек.
//
// Ключи лежат в IndexedDB расширения. Она открыта только его собственным страницам и
// background.js, а chrome.storage.local видит еще и content.js, то есть процесс вкладки
// Coursera. С разрешением unlimitedStorage браузер не сотрет ее при нехватке места на диске.
// Запись одна, поэтому меняется целиком:
//   без мастер-пароля – { keys: { id: ключ } };
//   с мастер-паролем  – { vault }, все ключи одним зашифрованным блоком:
//     пароль → PBKDF2-SHA256 → ключ AES-256-GCM. Сам пароль нигде не хранится.
// После ввода пароля ключ AES лежит в chrome.storage.session: это память браузера,
// на диск она не пишется, стирается при его закрытии, а content.js ее не видит.
const KeyStore = (() => {
  const IDS = ['gemini', 'groq', 'cerebras', 'openrouter', 'mistral', 'sambanova', 'nvidia', 'huggingface', 'cohere'];
  const GONE = ['github']; // GitHub Models закрыт 30.07.2026. Его ключ стираем сами: на странице удалить его уже нечем
  const UNLOCK = 'ch_unlock';
  const ITERATIONS = 600000;

  const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const random = (n) => crypto.getRandomValues(new Uint8Array(n));
  // Настройки и background.js меняют одно и то же – строго по очереди
  const locked = (fn) => navigator.locks.request('ch_keystore', fn);

  // ---------- Запись в IndexedDB. Звать только из locked ----------
  const channel = new BroadcastChannel('ch_keystore'); // другим страницам расширения: ключи изменились
  let opened = null;
  function openDb() {
    opened ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('ch_keystore', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('box');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opened = null; reject(req.error); };
    });
    return opened;
  }
  async function box(mode, act) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('box', mode);
      const req = act(tx.objectStore('box'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  }
  async function save(data) {
    await box('readwrite', (s) => s.put(data, 'data'));
    channel.postMessage('changed');
  }
  const known = (keys) => Object.fromEntries(Object.entries(keys).filter(([id]) => !GONE.includes(id)));
  async function load() {
    const data = (await box('readonly', (s) => s.get('data'))) || await adopt();
    if (data.keys && GONE.some((id) => id in data.keys)) {
      data.keys = known(data.keys);
      await save(data);
    }
    return data;
  }

  // Сборки до первого релиза держали ключи в chrome.storage.local. Переносим один раз: после этого
  // запись уже есть, и подброшенное в старое место никто не прочтет. Если был мастер-пароль,
  // берем только зашифрованный блок: открытые ключи рядом с ним могла подложить страница.
  async function adopt() {
    const slot = (id) => 'ch_key_' + id;
    const places = ['ch_vault', ...IDS.map(slot), ...GONE.map(slot)];
    const old = await chrome.storage.local.get(places);
    const data = old.ch_vault ? { vault: old.ch_vault }
      : { keys: Object.fromEntries(IDS.filter((id) => old[slot(id)]).map((id) => [id, old[slot(id)]])) };
    await save(data);
    await chrome.storage.local.remove(places);
    return data;
  }

  // ---------- Шифрование ----------
  async function derive(password, salt, iterations) {
    // normalize: одна и та же буква «й» на разных системах может вводиться по-разному
    const raw = new TextEncoder().encode(password.normalize('NFKC'));
    const base = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveBits']);
    return toB64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(salt), iterations }, base, 256));
  }
  const aes = (key) => crypto.subtle.importKey('raw', fromB64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);

  async function seal(keys, key, salt, iterations) {
    const iv = random(12); // новый при каждой записи: повторять его в GCM нельзя
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(key), new TextEncoder().encode(JSON.stringify(keys)));
    return { v: 1, salt, iterations, iv: toB64(iv), data: toB64(data) };
  }
  async function open(vault, key) {
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(vault.iv) }, await aes(key), fromB64(vault.data));
    return JSON.parse(new TextDecoder().decode(data));
  }

  // Ключ AES, если пароль уже введен. Соль сверяем: метка могла остаться от прежнего пароля.
  async function unlockedKey(vault) {
    const u = (await chrome.storage.session.get(UNLOCK))[UNLOCK];
    return u && u.salt === vault.salt ? u.key : null;
  }

  async function checkPassword(vault, password) {
    const key = await derive(password, vault.salt, vault.iterations);
    try { await open(vault, key); } catch (_) { throw new Error(tr('неверный пароль')); }
    return key;
  }

  return {
    // { id: ключ } или null, если ключи закрыты паролем
    read: () => locked(async () => {
      const { vault, keys } = await load();
      if (!vault) return keys;
      const key = await unlockedKey(vault);
      return key ? open(vault, key) : null;
    }),

    // 'off' – пароля нет, 'locked' – нужно ввести, 'open' – введен
    state: () => locked(async () => {
      const { vault } = await load();
      return !vault ? 'off' : (await unlockedKey(vault)) ? 'open' : 'locked';
    }),

    // Пустое значение удаляет ключ
    write: (id, value) => locked(async () => {
      const { vault, keys: plain } = await load();
      const key = vault && await unlockedKey(vault);
      if (vault && !key) throw new Error(tr('сначала введи мастер-пароль'));
      const keys = vault ? await open(vault, key) : plain;
      if (value) keys[id] = value; else delete keys[id];
      await save(vault ? { vault: await seal(keys, key, vault.salt, vault.iterations) } : { keys });
    }),

    enable: (password) => locked(async () => {
      const { vault, keys } = await load();
      if (vault) throw new Error(tr('мастер-пароль уже включен'));
      const salt = toB64(random(16));
      const key = await derive(password, salt, ITERATIONS);
      const sealed = await seal(keys, key, salt, ITERATIONS);
      // Открытые ключи заменяем, только убедившись, что зашифрованные читаются
      await open(sealed, key);
      await save({ vault: sealed });
      await chrome.storage.session.set({ [UNLOCK]: { salt, key } });
    }),

    unlock: (password) => locked(async () => {
      const { vault } = await load();
      if (!vault) return;
      const key = await checkPassword(vault, password);
      const keys = await open(vault, key);
      if (GONE.some((id) => id in keys)) await save({ vault: await seal(known(keys), key, vault.salt, vault.iterations) });
      await chrome.storage.session.set({ [UNLOCK]: { salt: vault.salt, key } });
    }),

    lock: () => chrome.storage.session.remove(UNLOCK),

    // Выключить пароль: ключи снова лежат открыто
    disable: (password) => locked(async () => {
      const { vault } = await load();
      if (!vault) return;
      await save({ keys: await open(vault, await checkPassword(vault, password)) });
      await chrome.storage.session.remove(UNLOCK);
    }),

    // Пароль забыт: расшифровать нельзя, остается стереть все
    reset: () => locked(async () => {
      await save({ keys: {} });
      await chrome.storage.session.remove(UNLOCK);
    }),

    // Изменения с другой страницы расширения. О своих страница знает сама
    onChange: (fn) => {
      channel.addEventListener('message', () => fn());
      chrome.storage.onChanged.addListener((ch) => { if (ch[UNLOCK]) fn(); });
    }
  };
})();
