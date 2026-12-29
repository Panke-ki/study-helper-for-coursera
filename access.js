// Доступ к сервисам ИИ и согласие на передачу данных.
// Подключается в background.js, на странице настроек и в content.js. Последнему доступно
// только согласие: chrome.permissions на страницах сайтов нет.
//
// При установке расширение получает доступ только к Coursera. Доступ к сервису ИИ
// браузер спрашивает, когда пользователь сохраняет его ключ (optional_host_permissions).
const Access = (() => {
  // Id совпадают с IDS в keystore.js, адреса – с optional_host_permissions в manifest.json
  const ORIGINS = {
    gemini: 'https://generativelanguage.googleapis.com/*',
    groq: 'https://api.groq.com/*',
    cerebras: 'https://api.cerebras.ai/*',
    openrouter: 'https://openrouter.ai/*',
    mistral: 'https://api.mistral.ai/*',
    sambanova: 'https://api.sambanova.ai/*',
    nvidia: 'https://integrate.api.nvidia.com/*',
    huggingface: 'https://router.huggingface.co/*',
    cohere: 'https://api.cohere.ai/*'
  };
  const CONSENT = 'ch_consent';
  // Увеличить, если данные начнут уходить куда-то еще: согласие спросим заново
  const CONSENT_VERSION = 1;

  return {
    CONSENT,
    // Set с id сервисов, к которым доступ разрешен
    granted: async () => {
      const ids = Object.keys(ORIGINS);
      const ok = await Promise.all(ids.map((id) => chrome.permissions.contains({ origins: [ORIGINS[id]] })));
      return new Set(ids.filter((_, i) => ok[i]));
    },
    // Звать прямо из обработчика клика, до любого await: иначе браузер откажет
    request: (ids) => chrome.permissions.request({ origins: ids.map((id) => ORIGINS[id]) }),
    drop: (ids) => chrome.permissions.remove({ origins: ids.map((id) => ORIGINS[id]) }),
    ids: Object.keys(ORIGINS),
    // Разрешен ли сейчас доступ к серверу с этим адресом
    allowed: (url) => chrome.permissions.contains({ origins: [new URL(url).origin + '/*'] }),

    agreed: async () => (await chrome.storage.local.get(CONSENT))[CONSENT]?.v === CONSENT_VERSION,
    agree: () => chrome.storage.local.set({ [CONSENT]: { v: CONSENT_VERSION, t: Date.now() } }),
    withdraw: () => chrome.storage.local.remove(CONSENT),

    onChange: (fn) => {
      chrome.permissions.onAdded.addListener(fn);
      chrome.permissions.onRemoved.addListener(fn);
      chrome.storage.onChanged.addListener((ch) => { if (ch[CONSENT]) fn(); });
    }
  };
})();
