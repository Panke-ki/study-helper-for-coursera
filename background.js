importScripts('lang.js', 'keystore.js', 'access.js', 'memstore.js');

const API = 'https://generativelanguage.googleapis.com/v1beta';
const COURSERA = 'https://www.coursera.org';

// Быстрые модели по замерам (12.2026): 3.5-flash ~1.5 с, 3.5-flash-lite ~1 с.
// 3.6/3.7/3.8-flash отвечают ~40 с – их берем только если быстрых больше нет.
const PREFERRED = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const FALLBACK_MODELS = PREFERRED;

let modelsCache = null; // { list, all, time }

// Все запросы к сервисам ИИ идут отсюда. Согласие и доступ проверяем перед каждым: их могли
// отозвать, пока вопрос идет от сервиса к сервису. Без omit браузер приложил бы cookie сайта
// этого сервиса, а при переадресации ключ и вопрос ушли бы на другой адрес.
async function aiFetch(url, options) {
  if (!(await Access.agreed())) throw new Error(tr('согласие на отправку данных отозвано'));
  if (!(await Access.allowed(url))) throw new Error(tr('доступ к сервису отозван'));
  return fetch(url, { ...options, credentials: 'omit', redirect: 'error' });
}

// Уровни ИИ (кнопки «Умнее» / «Слабее» на панели):
// 0 Легкий   – только lite, без размышлений (самый быстрый)
// 1 Обычный  – как раньше: 3.5-flash, немного размышлений
// 2 Умный    – самые новые Flash (3.8/3.7/3.6), глубокое размышление, медленнее
// 3 Максимум – Pro-модели (на бесплатном ключе обычно лимит 0 → откат на «Умный»)
// Если модель уровня недоступна (лимит/перегрузка), берем следующую, вплоть до уровней ниже.
const LEVEL_NAMES = ['Легкий', 'Обычный', 'Умный', 'Максимум'];
const LITE_STATIC = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
const SMART_STATIC = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-flash-latest', 'gemini-3.5-flash'];
const PRO_STATIC = ['gemini-pro-latest', 'gemini-3.1-pro-preview', 'gemini-2.5-pro'];

function versionOf(name) {
  const m = name.match(/gemini-(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : 0;
}

// Спрашиваем у Google, какие модели сейчас доступны этому ключу,
// и берем самые новые Flash – чтобы не ломаться, когда старые отключают.
async function getModels(apiKey) {
  if (modelsCache && Date.now() - modelsCache.time < 6 * 3600 * 1000) return modelsCache.list;
  try {
    const res = await aiFetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': apiKey } });
    if (!res.ok) return FALLBACK_MODELS;
    const data = await res.json();
    const names = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /^gemini-[\d.]+-flash/.test(n))
      .filter(n => !/image|tts|audio|live|native|thinking|exp|embedding|computer|robotics/i.test(n));

    const score = (n) => {
      let s = versionOf(n) * 10;
      if (/preview/.test(n)) s -= 3;  // стабильные выше превью той же версии
      if (/lite/.test(n)) s -= 1;     // lite – запасной вариант (отдельный лимит)
      if (/-\d{2,}$/.test(n)) s -= 0.5; // датированные снапшоты ниже основного имени
      return s;
    };
    names.sort((a, b) => score(b) - score(a));

    // Сначала быстрые из PREFERRED (если еще доступны), потом самые новые из найденных
    const available = new Set(names);
    const fast = PREFERRED.filter(n => available.has(n));
    const list = [...new Set([...fast, ...names.slice(0, 2)])].slice(0, 5);

    // Все доступные имена gemini (для уровней «Умный»/«Максимум»)
    const all = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''));

    modelsCache = { list: list.length ? list : FALLBACK_MODELS, all: new Set(all), time: Date.now() };
    return modelsCache.list;
  } catch (_) {
    return FALLBACK_MODELS;
  }
}

async function modelsForLevel(apiKey, level) {
  const normal = await getModels(apiKey);
  const all = modelsCache?.all;
  const avail = (arr) => all ? arr.filter(n => all.has(n)) : arr;

  const lite = avail(LITE_STATIC);
  // Новые Flash по версии (не lite/preview), сверху самые новые
  const smartDyn = all ? [...all]
    .filter(n => /^gemini-[\d.]+-flash$/.test(n) && versionOf(n) >= 3.5)
    .sort((a, b) => versionOf(b) - versionOf(a)) : [];
  const smart = [...new Set([...avail(SMART_STATIC), ...smartDyn])];
  const proDyn = all ? [...all]
    .filter(n => /^gemini-[\d.]+-pro(-preview)?$/.test(n))
    .sort((a, b) => versionOf(b) - versionOf(a)) : [];
  const pro = [...new Set([...avail(PRO_STATIC), ...proDyn])];

  let chain;
  if (level <= 0) chain = [...lite, ...normal];
  else if (level === 1) chain = normal;
  else if (level === 2) chain = [...smart, ...normal];
  else chain = [...pro, ...smart, ...normal];
  return [...new Set(chain)];
}

// thinking: число (бюджет) или 'high' для уровней «Умный»/«Максимум»
function thinkingConfigFor(model, thinking) {
  const high = thinking === 'high';
  if (/gemini-2\.5/.test(model)) {
    if (high) return { thinkingBudget: -1 };              // динамический (максимум по задаче)
    if (/pro/.test(model)) return { thinkingBudget: Math.max(thinking, 128) }; // pro не умеет 0
    return { thinkingBudget: thinking };
  }
  if (versionOf(model) >= 3 || /latest/.test(model)) {
    if (high) return { thinkingLevel: 'high' };
    if (/pro/.test(model)) return { thinkingLevel: 'low' }; // pro не умеет minimal
    return { thinkingLevel: thinking > 0 ? 'low' : 'minimal' };
  }
  return null;
}

// image – скриншот экрана (base64 JPEG без префикса) или null
async function callModel(model, apiKey, prompt, thinking, useThinkingConfig, image = null, signal = null) {
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort());
  const timeout = setTimeout(() => controller.abort(), thinking === 'high' ? 120000 : 45000);
  const generationConfig = { temperature: 0.3 };
  const tc = useThinkingConfig ? thinkingConfigFor(model, thinking) : null;
  if (tc) generationConfig.thinkingConfig = tc;

  try {
    const res = await aiFetch(`${API}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [...(image ? [{ inline_data: { mime_type: 'image/jpeg', data: image } }] : []), { text: prompt }] }],
        generationConfig
      }),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------- Другие бесплатные ИИ (OpenAI-совместимые API) ----------
// Ключи вводятся на панели («Другие ИИ»). Берем сильнейшие модели из prefer,
// которые сейчас есть у провайдера (список спрашиваем у /models).
const PROVIDERS = {
  groq: {
    title: 'Groq',
    url: 'https://api.groq.com/openai/v1',
    // Проверено 15.12.2026: gpt-oss-120b ~1 с и отвечает верно (qwen3.8-27b упирается в лимит токенов)
    prefer: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'moonshotai/kimi-k2-instruct-0905', 'llama-3.3-70b-versatile']
  },
  cerebras: {
    title: 'Cerebras',
    url: 'https://api.cerebras.ai/v1',
    prefer: ['gpt-oss-120b', 'qwen-3-235b-a22b-thinking-2507', 'qwen-3-235b-a22b-instruct-2507', 'zai-glm-4.6', 'llama-3.3-70b']
  },
  openrouter: {
    title: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1',
    // Проверено 15.12.2026: glm-5.3 умнее, но часто в лимите (отказ быстрый); muse-ember-1.1 ~14 с, отвечает верно
    prefer: ['z-ai/glm-5.3:free', 'meta/muse-ember-1.1:free', '~z-ai/glm-latest:free', 'deepseek/deepseek-r1-0528:free', 'qwen/qwen3-235b-a22b:free', 'openai/gpt-oss-120b:free'],
    freeOnly: true
  },
  mistral: {
    title: 'Mistral',
    url: 'https://api.mistral.ai/v1',
    prefer: ['magistral-medium-latest', 'mistral-large-latest', 'mistral-medium-latest']
  },
  // Еще бесплатные (списки моделей сверены 17.12.2026)
  sambanova: {
    title: 'SambaNova',
    url: 'https://api.sambanova.ai/v1',
    prefer: ['GLM-5.3', 'gpt-oss-120b', 'MiniMax-M3.1-Flash']
  },
  nvidia: {
    title: 'NVIDIA',
    url: 'https://integrate.api.nvidia.com/v1',
    prefer: ['moonshotai/kimi-k3.1-pro', 'nvidia/nemotron-3-ultra-550b-a55b', 'minimaxai/minimax-m3.1-flash', 'z-ai/glm-5.3-flash']
  },
  huggingface: {
    title: 'HuggingFace',
    url: 'https://router.huggingface.co/v1',
    prefer: ['deepseek-ai/DeepSeek-V4-Pro', 'moonshotai/Kimi-K3.1-Pro', 'zai-org/GLM-5.3', 'openai/gpt-oss-120b']
  },
  cohere: {
    title: 'Cohere',
    url: 'https://api.cohere.ai/compatibility/v1',
    prefer: ['command-a-reasoning-08-2025', 'command-a-03-2025']
  }
};
const extModelsCache = {}; // provider -> { list, time, key }

async function extModels(provider, key) {
  const P = PROVIDERS[provider];
  const c = extModelsCache[provider];
  if (c && c.key === key && Date.now() - c.time < 6 * 3600 * 1000) return c.list;
  let list = P.prefer.slice(0, 2);
  try {
    const res = await aiFetch(`${P.url}/models`, { headers: { Authorization: `Bearer ${key}` } });
    if (res.ok) {
      const data = await res.json();
      const ids = (Array.isArray(data) ? data : (data.data || data.models || [])).map(m => m.id || m.name).filter(Boolean);
      const have = new Set(ids);
      let found = P.prefer.filter(id => have.has(id));
      // Предпочтительных нет – берем любые бесплатные/крупные (обновились названия)
      if (!found.length) {
        found = ids.filter(id => P.freeOnly ? /:free$/.test(id) : true)
          .filter(id => /(r1|gpt-oss|gpt-5|qwen3|qwen-3|kimi|large|70b|235b|magistral|glm|muse|deepseek-v|minimax|ultra|command-a)/i.test(id))
          .filter(id => !/(guard|whisper|tts|embed|vision|ocr|moderation|retriev|safety|coder)/i.test(id));
      }
      if (found.length) list = found.slice(0, 3);
    }
  } catch (_) {}
  extModelsCache[provider] = { list, time: Date.now(), key };
  return list;
}

async function extChain(keys) {
  const out = [];
  for (const provider of Object.keys(PROVIDERS)) {
    const key = (keys?.[provider] || '').trim();
    if (!key) continue;
    for (const model of await extModels(provider, key)) out.push({ provider, model, key });
  }
  return out;
}

async function callOpenAI(provider, model, key, prompt, image = null, timeoutMs = 120000) {
  const P = PROVIDERS[provider];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const content = image
    ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } }]
    : prompt;
  const body = { model, messages: [{ role: 'user', content }], temperature: 0.3 };
  if (/gpt-oss/.test(model) && provider !== 'openrouter') body.reasoning_effort = 'high';
  try {
    const res = await aiFetch(`${P.url}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    let text = data?.choices?.[0]?.message?.content || '';
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(); // размышления reasoning-моделей
    return { res, data, text };
  } finally {
    clearTimeout(timeout);
  }
}

// Google на неверный ключ отвечает не 401, а 400 «API key not valid»
const badKey = (status, msg) => status === 401 || status === 403
  || (status === 400 && /api key (not valid|expired)/i.test(msg || ''));

function errText(status, msg) {
  return status === 429 ? tr('лимит исчерпан') : status === 503 ? tr('перегружена')
    : badKey(status, msg) ? tr('неверный ключ') : (msg || `HTTP ${status}`).slice(0, 120);
}

// ---------- Зрение: ИИ видит экран ----------
// Gemini получает скриншот напрямую. Groq/Cerebras/Mistral (gpt-oss и др.) картинки не видят,
// поэтому на уровнях «Умный»/«Максимум» сначала быстрая модель со зрением описывает экран,
// и это описание добавляется к вопросу – так «видят» все ИИ в цепочке.
// Проверено 16.12.2026: gemini-3.5-flash-lite ~2 с, OpenRouter nemotron-3.5-super-vl:free ~6 с.
const VISION_OPENROUTER = ['nvidia/nemotron-3.5-super-vl:free', 'google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free'];
const DESCRIBE_PROMPT =
  'Это скриншот экрана студента на Coursera. Перепиши и опиши все, что видно в основной области: ' +
  'весь текст заданий, вопросов и вариантов ответа дословно, а также картинки, графики, диаграммы, таблицы, формулы, код ' +
  '(со всеми числами и подписями). Панель "Study Helper for Coursera" и меню сайта не описывай. Не решай задание, только опиши.';

async function describeScreen(apiKey, keys, image) {
  const lite = [...new Set([...LITE_STATIC.filter(n => !modelsCache?.all || modelsCache.all.has(n)), 'gemini-3.5-flash-lite'])];
  for (const model of apiKey ? lite.slice(0, 2) : []) {
    try {
      const { res, data } = await callModel(model, apiKey, DESCRIBE_PROMPT, 0, true, image);
      const text = res.ok ? (data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('') : '';
      if (text) return text;
      if (badKey(res.status, data?.error?.message)) break;
    } catch (_) {}
  }
  const key = (keys?.openrouter || '').trim();
  if (key) {
    for (const model of VISION_OPENROUTER) {
      try {
        const { res, text } = await callOpenAI('openrouter', model, key, DESCRIBE_PROMPT, image, 45000);
        if (res.ok && text) return text;
      } catch (_) {}
    }
  }
  return '';
}

// Модель бывает перегружена и молчит по минуте. Поэтому на быстрых уровнях не ждем ее:
// через HEDGE_MS параллельно спрашиваем следующую и берем первый готовый ответ.
// Настройка на панели это отключает (hedge = false): тогда следующую – только после отказа или таймаута.
const HEDGE_MS = 7000;
const slowUntil = {}; // модель → до какого времени ставим ее в конец очереди

// tryModel отдает ответ, null (спросить следующую) или false (дальше спрашивать бесполезно)
function raceModels(models, tryModel, hedge) {
  const slow = (m) => (slowUntil[m] || 0) > Date.now();
  const list = [...models.filter(m => !slow(m)), ...models.filter(slow)];
  return new Promise((resolve) => {
    const stop = new AbortController();
    let i = 0, running = 0, done = false, timer = null;
    const finish = (r) => { done = true; clearTimeout(timer); resolve(r); stop.abort(); };
    const next = () => {
      clearTimeout(timer);
      if (done) return;
      if (i >= list.length) { if (!running) finish(null); return; }
      const model = list[i++];
      const later = () => { slowUntil[model] = Date.now() + 180000; };
      running++;
      if (hedge) timer = setTimeout(() => { later(); next(); }, HEDGE_MS);
      tryModel(model, stop.signal).then((r) => {
        running--;
        if (done) return;
        if (r) return finish(r);
        if (r === false) return finish(null);
        later();
        next();
      });
    };
    next();
  });
}

// Ключи читаем из хранилища расширения сами – страницы и фреймы их не передают.
// Берем только сервисы, к которым пользователь разрешил доступ.
async function loadKeys() {
  await Lang.ready;
  if (!(await Access.agreed())) throw new Error(tr('нужно согласие на отправку данных – на вкладке «ИИ» нажми «API-ключи»'));
  const saved = await KeyStore.read();
  if (!saved) throw new Error(tr('ключи закрыты мастер-паролем – на вкладке «ИИ» нажми «API-ключи» и введи пароль'));
  if (!Object.values(saved).some(Boolean)) throw new Error(tr('нет ключей ИИ – на вкладке «ИИ» нажми «API-ключи» и добавь хотя бы один'));
  const granted = await Access.granted();
  const keys = Object.fromEntries(['gemini', ...Object.keys(PROVIDERS)].map((id) => [id, granted.has(id) ? saved[id] || '' : '']));
  if (!Object.values(keys).some(Boolean)) throw new Error(tr('нет доступа к сервисам ИИ – на вкладке «ИИ» нажми «API-ключи» и разреши доступ'));
  return keys;
}

async function ask(apiKey, prompt, thinking, level = 1, keys = {}, image = null, hedge = true) {
  let seen = '';
  // Сам скриншот получает только Gemini, остальным – лишь его описание: про приложенный снимок им не пишем
  const shotNote = image ? '\n\nК вопросу приложен скриншот экрана пользователя – смотри на него: там могут быть картинки, графики, формулы, которых нет в тексте.' : '';
  if (image) {
    if (level >= 2) {
      const desc = await describeScreen(apiKey, keys, image);
      if (desc) {
        prompt += `\n\nЧто сейчас на экране (описание скриншота):\n${desc.slice(0, 6000)}`;
        seen = tr(' +экран');
      }
    } else {
      seen = tr(' +экран');
    }
  }

  // Без ключа Gemini в Google ничего не отправляем
  const gemini = (apiKey ? await modelsForLevel(apiKey, level) : []).map(model => ({ provider: 'gemini', model }));

  // «Умный»: другие ИИ (Groq ~1 с) → новые Gemini Flash → обычные Gemini
  // «Максимум»: Gemini Pro → другие ИИ → новые Flash → обычные
  const ext = level >= 2 ? await extChain(keys) : [];
  let chain;
  if (level === 2) {
    chain = [...ext, ...gemini];
  } else if (level >= 3) {
    const proCount = gemini.filter(m => /pro/.test(m.model)).length;
    chain = [...gemini.slice(0, proCount), ...ext, ...gemini.slice(proCount)];
  } else {
    chain = gemini;
  }

  if (level <= 0) thinking = 0;
  if (level >= 2) thinking = 'high';
  const errors = [];
  const dead = new Set(); // провайдеры с неверным ключом
  const started = Date.now();

  // Один запрос к Gemini: ответ, null или false – ключ неверный (причина – в errors)
  const tryGemini = async (model, signal = null) => {
    try {
      let { res, data } = await callModel(model, apiKey, prompt + shotNote, thinking, true, image, signal);
      // Модель не поддерживает уровень "minimal" – повторяем с "low"
      if (res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
        ({ res, data } = await callModel(model, apiKey, prompt + shotNote, thinking === 'high' ? 1 : Math.max(thinking, 1), true, image, signal));
      }
      if (res.ok) {
        const text = (data?.candidates?.[0]?.content?.parts || [])
          .filter(p => !p.thought).map(p => p.text || '').join('');
        if (text) return { ok: true, text, model: model + (image ? tr(' +экран') : ''), level: tr(LEVEL_NAMES[level] || '') };
        errors.push(tr`${model}: пустой ответ`);
        return null;
      }
      errors.push(`${model}: ${errText(res.status, data?.error?.message)}`);
      if (badKey(res.status, data?.error?.message)) { dead.add('gemini'); return false; }
      if (res.status === 404) modelsCache = null;                      // список устарел
    } catch (err) {
      if (signal?.aborted) return null; // отменили сами: ответила другая модель или ключ неверный
      errors.push(`${model}: ${err.name === 'AbortError' ? tr('таймаут') : err.message}`);
    }
    return null;
  };

  if (level <= 1) {
    const r = await raceModels(gemini.map(m => m.model), tryGemini, hedge);
    if (r) return r;
    chain = await extChain(keys); // весь Gemini недоступен – пробуем другие ИИ
  }

  for (const { provider, model, key } of chain) {
    // Общий лимит времени, чтобы вкладка не ждала бесконечно (iframe ждет 300 с)
    if (Date.now() - started > 240000) { errors.push(tr('общий таймаут')); break; }
    if (dead.has(provider)) continue;
    if (!(await Access.agreed())) throw new Error(tr('согласие на отправку данных отозвано'));
    if (provider === 'gemini') {
      const r = await tryGemini(model);
      if (r) return r;
      continue;
    }
    const label = `${PROVIDERS[provider].title}: ${model}`;
    try {
      const { res, data, text } = await callOpenAI(provider, model, key, prompt);
      if (res.ok && text) return { ok: true, text, model: label + (level >= 2 ? seen : ''), level: tr(LEVEL_NAMES[level] || '') };
      errors.push(`${label}: ${res.ok ? tr('пустой ответ') : errText(res.status, data?.error?.message)}`);
      if (badKey(res.status, data?.error?.message)) dead.add(provider);
      if (res.status === 404) delete extModelsCache[provider];
    } catch (err) {
      errors.push(`${label}: ${err.name === 'AbortError' ? tr('таймаут') : err.message}`);
    }
  }
  return { ok: false, error: errors.join(' | ') || 'Unknown error' };
}


// ---------- Прогон видео курса в нескольких окнах ----------
// Ускорить один поток нельзя: Coursera засчитывает видео, только если реально
// потрачено >= ~1/3 его длины (замеры: 3× проходит, 4× уже нет). Зато можно гнать
// несколько окон сразу – скрытые ВКЛАДКИ плеер ставит на паузу, а неактивные
// ОКНА продолжают играть (проверено). N окон = курс в N раз быстрее.
//
// Очередь лежит в chrome.storage.session, а не в переменной: видео на 3× идет
// минуты, а браузер усыпляет этот скрипт через ~30 с и стирает все переменные.
const RUN_EMPTY = {
  // «Место» – одно окно прогона. Ключ – id окна при открытии, а искать место надо по
  // вкладке (tabs): ее могут перетащить в другое окно.
  queue: [], windowIds: [], cur: {}, tabs: {}, total: 0, done: 0, failed: 0, failRow: 0, stopped: false, blocked: false, meta: null,
  last: {},                       // последний ответ месту – на случай повторного запроса
  miss: {}, going: {}, reopen: {}, again: {}, fixes: 0, net: true // для сторожа
};
const RUN_MAX_FAIL_ROW = 5;
const RUN_ALARM = 'ch-run-guard';
const RUN_MISS_MAX = 2;           // столько опросов подряд без ответа – открываем видео заново
const RUN_MISS_LOADING = 6;       // а если страница еще грузится – ждем дольше
const RUN_REOPEN_MAX = 3;         // столько раз открываем одно видео заново, потом оставляем его

// Все действия с очередью – строго по одному, иначе два окна возьмут одно и то же видео
let runnerLock = Promise.resolve();
function withRunner(fn) {
  const job = runnerLock.then(async () => {
    const st = { ...structuredClone(RUN_EMPTY), ...((await chrome.storage.session.get('runner')).runner || {}) };
    try { return await fn(st); }
    finally { await chrome.storage.session.set({ runner: st }); }
  });
  runnerLock = job.catch(() => {});
  return job;
}

// id урока из адреса /learn/<курс>/<тип>/<id>/…
const lectureOf = (url) => url?.match(/\/learn\/[^/]+\/[^/]+\/([^/#?]+)/)?.[1] || '';

// Сторож и запрет засыпания включены ровно пока есть недосмотренные видео
function runnerGuard(on) {
  if (on) {
    chrome.alarms.create(RUN_ALARM, { periodInMinutes: 0.5 });
    chrome.power?.requestKeepAwake('system'); // компьютер не засыпает, экран гаснуть может
  } else {
    chrome.alarms.clear(RUN_ALARM);
    chrome.power?.releaseKeepAwake();
  }
}

// Вкладка прогона: без звука с первой секунды, и браузер не выгружает ее ради экономии памяти
async function quietTab(tabId) {
  if (tabId) await chrome.tabs.update(tabId, { muted: true, autoDiscardable: false }).catch(() => {});
}

function dropSlot(st, slot) {
  st.windowIds = st.windowIds.filter((x) => x !== slot);
  for (const m of [st.cur, st.tabs, st.last, st.miss, st.going]) delete m[slot];
  if (!Object.keys(st.cur).length) runnerGuard(false);
}

// Записываем итог текущего видео места
function settle(st, slot, { ok, skipped, again }) {
  const cur = st.cur[slot];
  if (!cur) return;
  const id = lectureOf(cur);
  delete st.cur[slot];
  delete st.reopen[id];
  if (!ok && again && !st.again[id]) {
    // Зависло – вернем в конец очереди и попробуем еще один раз
    st.again[id] = true;
    st.queue.push(cur);
    return;
  }
  st.done++;
  if (ok) { st.failRow = 0; return; }
  st.failed++;
  // Пропуск кнопкой «Скип» – не сбой, прогон из-за него не останавливаем
  if (!skipped && ++st.failRow >= RUN_MAX_FAIL_ROW) st.stopped = true;
}

// Выдаем месту следующее видео. Больше нечего – закрываем вкладку. Именно вкладку, а не
// окно: если рядом открыли свою, она останется. После остановки из-за сбоев окно
// оставляем, чтобы было видно, что случилось.
function assign(st, slot) {
  st.miss[slot] = 0;
  const url = st.stopped ? null : st.queue.shift();
  if (url) {
    st.cur[slot] = url;
    st.going[slot] = true;
    return url;
  }
  st.going[slot] = false;
  if (st.stopped) {
    if (!Object.keys(st.cur).length) runnerGuard(false);
  } else {
    const tabId = st.tabs[slot];
    dropSlot(st, slot);
    if (tabId) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 1500);
  }
  return null;
}

// Закрываем вкладки прогона, кроме keepTab – той, из которой нажали кнопку
async function runnerClose(st, keepTab) {
  const tabs = Object.values(st.tabs).filter((id) => id && id !== keepTab);
  Object.assign(st, structuredClone(RUN_EMPTY));
  runnerGuard(false);
  for (const id of tabs) {
    try { await chrome.tabs.remove(id); } catch (_) {}
  }
}

const runnerStop = (keepTab) => withRunner((st) => runnerClose(st, keepTab));

// Coursera ответила «too-many-requests»: закрываем все окна прогона, чтобы не слать новых запросов.
// Счет оставляем – его покажет управляющая вкладка. tabId – окно, которое это увидело.
const runnerBlocked = (tabId) => withRunner(async (st) => {
  if (tabId !== undefined && !Object.values(st.tabs).includes(tabId)) return;
  const { done, total, failed } = st;
  await runnerClose(st);
  Object.assign(st, { blocked: true, done, total, failed });
});

// Адреса присылает страница, поэтому открываем только уроки Coursera
function isLesson(url) {
  try { const u = new URL(url); return u.origin === COURSERA && u.pathname.startsWith('/learn/'); } catch (_) { return false; }
}

const runnerStart = (urls, windows, meta, keepTab) => withRunner(async (st) => {
  await runnerClose(st, keepTab);
  st.queue = urls.slice();
  st.total = urls.length;
  st.meta = meta || null;
  const n = Math.max(1, Math.min(6, Number(windows) || 3));
  for (let i = 0; i < n && st.queue.length; i++) {
    const url = st.queue[0];
    try {
      const w = await chrome.windows.create({
        url, focused: false, width: 1000, height: 760,
        left: 60 + i * 40, top: 60 + i * 40
      });
      st.queue.shift();
      st.windowIds.push(w.id);
      st.cur[w.id] = url;
      st.tabs[w.id] = w.tabs?.[0]?.id ?? (await chrome.tabs.query({ windowId: w.id }))[0]?.id;
      st.going[w.id] = true;
      await quietTab(st.tabs[w.id]);
    } catch (err) {
      if (!st.windowIds.length) return { ok: false, error: err.message };
      break; // часть окон открылась – работаем теми, что есть
    }
  }
  runnerGuard(true);
  return { ok: true, started: st.windowIds.length, total: st.total };
});

const slotOfTab = (st, tabId) => st.windowIds.find((w) => st.tabs[w] === tabId);

// Окно закончило видео (item) и просит следующее. req – номер запроса: страница шлет его
// повторно, если ответ потерялся, и должна получить тот же ответ, а не еще одно видео.
const runnerNext = (tabId, { item, req, ok, skipped, again }) => withRunner((st) => {
  const info = () => ({ done: st.done, total: st.total, left: st.queue.length, stopped: st.stopped });
  const slot = slotOfTab(st, tabId);
  if (slot === undefined) return info();
  if (req && st.last[slot]?.req === req) return st.last[slot].reply;
  const cur = st.cur[slot];
  // Спрашивает не то видео, что выдано (окно ушло на другую страницу) – отправляем на выданное
  if (cur && item && lectureOf(cur) !== item) return { url: cur, ...info() };
  settle(st, slot, { ok, skipped, again });
  const url = assign(st, slot);
  const reply = { ...(url ? { url } : {}), ...info() };
  if (st.tabs[slot]) st.last[slot] = { req, reply };
  return reply;
});

// Пользователь закрыл вкладку прогона – ее видео считаем незасчитанным
chrome.tabs.onRemoved.addListener((tabId) => {
  withRunner((st) => {
    const slot = slotOfTab(st, tabId);
    if (slot === undefined) return;
    settle(st, slot, { ok: false, skipped: true });
    dropSlot(st, slot);
  });
});

// ---------- Сторож прогона ----------
// Раз в полминуты спрашивает каждое окно, идет ли видео. Мелкие остановки окно чинит само
// (content.js: толчок плеера, перезагрузка). Здесь – то, что изнутри страницы не починить:
// вкладка упала, выгружена браузером или показывает ошибку загрузки.
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms, null))]);

async function courseraOnline() {
  try {
    const r = await withTimeout(fetch(COURSERA + '/robots.txt', { method: 'HEAD', cache: 'no-store' }), 8000);
    return r?.status === 429 ? 'blocked' : !!r;
  } catch (_) { return false; }
}

async function runnerCheck() {
  const st = await withRunner((s) => structuredClone(s));
  const slots = st.windowIds.filter((slot) => st.cur[slot]);
  if (!slots.length) return runnerGuard(false);
  runnerGuard(true);

  // Опрос – вне замка очереди: окно во время ответа может само попросить следующее видео
  const answers = {};
  await Promise.all(slots.map(async (slot) => {
    if (!st.tabs[slot]) return;
    const a = await withTimeout(
      chrome.tabs.sendMessage(st.tabs[slot], { type: 'CH_RUN_PING' }, { frameId: 0 }).catch(() => null), 5000);
    if (a && !a.finished) answers[slot] = a; // «закончил», а видео еще числится за ним – чиним как молчащее
  }));
  const net = slots.every((slot) => answers[slot]) || await courseraOnline();
  if (net === 'blocked') return runnerBlocked();

  await withRunner(async (s) => {
    s.net = net;
    for (const slot of slots) {
      if (s.cur[slot] !== st.cur[slot]) continue; // за это время окно уже взяло другое видео
      s.going[slot] = !!answers[slot]?.going;
      if (answers[slot]) { s.miss[slot] = 0; continue; }
      if (!net) continue; // связи нет – перезапуск не поможет, ждем
      const tab = s.tabs[slot] ? await chrome.tabs.get(s.tabs[slot]).catch(() => null) : null;
      if (!tab) { // вкладки больше нет
        settle(s, slot, { ok: false, skipped: true });
        dropSlot(s, slot);
        continue;
      }
      s.miss[slot] = (s.miss[slot] || 0) + 1;
      if (s.miss[slot] < (tab.status === 'loading' ? RUN_MISS_LOADING : RUN_MISS_MAX)) continue;
      s.miss[slot] = 0;

      // Счетчик не сбрасываем, даже если страница ненадолго ожила: иначе падающая
      // на каждой загрузке страница перезапускалась бы вечно.
      const id = lectureOf(s.cur[slot]);
      s.reopen[id] = (s.reopen[id] || 0) + 1;
      if (s.reopen[id] > RUN_REOPEN_MAX) {
        settle(s, slot, { ok: false, again: true });
        if (!assign(s, slot)) continue;
      }
      s.fixes++;
      delete s.last[slot];
      await openInTab(tab, s.cur[slot]).catch(() => {});
    }
  });
}

// Тот же адрес с хэшем браузер не перезагружает – для него нужен reload
async function openInTab(tab, url) {
  if ((tab.url || '').split('#')[0] === url.split('#')[0]) await chrome.tabs.reload(tab.id);
  else await chrome.tabs.update(tab.id, { url });
}

// Видео в свернутом окне не удалось запустить – разворачиваем окно, не отбирая фокус
async function runnerShow(windowId) {
  const w = await chrome.windows.get(windowId);
  if (w.state === 'minimized') await chrome.windows.update(windowId, { state: 'normal', focused: false });
  else await chrome.windows.update(windowId, { drawAttention: true });
}

chrome.alarms.onAlarm.addListener((a) => { if (a.name === RUN_ALARM) runnerCheck().catch(() => {}); });

// ---------- Уведомление об окончании ----------
// Висит, пока его не закроют. id вкладки – в id уведомления: к моменту клика браузер
// мог усыпить этот скрипт и стереть переменные.
const DONE_ID = 'ch-done-';
async function notifyDone(tab, text) {
  await Lang.ready;
  // Мигание на панели задач – на случай, если уведомления в системе выключены
  chrome.windows.update(tab.windowId, { drawAttention: true }).catch(() => {});
  const id = DONE_ID + tab.id;
  await chrome.notifications.clear(id); // иначе повторное лишь молча обновит старое
  await chrome.notifications.create(id, {
    type: 'basic', iconUrl: chrome.runtime.getURL('icon128.png'), title: tr('Study Helper for Coursera закончил работу'),
    message: text || tr('Вернись на вкладку курса, чтобы посмотреть итог.'), priority: 2, requireInteraction: true
  });
}
chrome.notifications.onClicked.addListener(async (id) => {
  if (!id.startsWith(DONE_ID)) return;
  chrome.notifications.clear(id);
  try {
    const tab = await chrome.tabs.update(Number(id.slice(DONE_ID.length)), { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch (_) {} // вкладку уже закрыли
});

// Клик по значку дает расширению временный доступ к этой вкладке (activeTab) – без него
// браузер не отдает скриншот. На других сайтах значок просто открывает настройки.
chrome.action.onClicked.addListener((tab) => {
  if ((tab.url || '').startsWith(COURSERA + '/')) chrome.tabs.sendMessage(tab.id, { type: 'CH_SHOT_OK' }, { frameId: 0 }).catch(() => {});
  else chrome.runtime.openOptionsPage();
});

// Первый запуск и обновление со старой версии: показываем, какие данные куда уходят
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  KeyStore.read().catch(() => {}); // ключи из сборок до первого релиза сразу переезжают в новое хранилище
  if ((reason === 'install' || reason === 'update') && !(await Access.agreed())) chrome.runtime.openOptionsPage();
});

// Снимаем только вкладку, которая просит, и только пока она на экране: браузер отдает снимок
// активной вкладки окна, а ею могла уже стать чужая
async function capture({ tab, frameId }) {
  const onScreen = async () => { const t = await chrome.tabs.get(tab.id); return t.active && t.windowId === tab.windowId; };
  if (!tab || frameId !== 0 || !(await onScreen())) throw new Error(tr('нет снимка'));
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
  if (!dataUrl || !(await onScreen())) throw new Error(tr('нет снимка'));
  return dataUrl.replace(/^data:image\/\w+;base64,/, '');
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const fail = (err) => sendResponse({ ok: false, error: err.message });
  // Скриншот видимой части вкладки (панель помощника на это время прячется в content.js)
  if (request.type === 'CH_CAPTURE') { capture(sender).then((image) => sendResponse({ ok: true, image }), fail); return true; }
  if (request.type === 'CH_OPEN_OPTIONS') { chrome.runtime.openOptionsPage().then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_OPEN_MEMORY') { chrome.tabs.create({ url: chrome.runtime.getURL('memory.html') }).then(() => sendResponse({ ok: true }), fail); return true; }
  // Сообщения между фреймами одной вкладки: to – 'top' или 'frames'
  if (request.type === 'CH_RELAY') {
    if (sender.tab) {
      const { to, msg } = request;
      chrome.tabs.sendMessage(sender.tab.id, { type: 'CH_RELAYED', to, msg }, to === 'top' ? { frameId: 0 } : {}).catch(() => {});
    }
    sendResponse({ ok: true });
    return;
  }
  // Вопрос к ИИ из фрейма: уровень и скриншот знает верхняя страница, спрашивает она
  if (request.type === 'CH_ASK_FRAME') {
    const { prompt, thinking, noImage } = request;
    chrome.tabs.sendMessage(sender.tab.id, { type: 'CH_ASK_TOP', prompt, thinking, noImage }, { frameId: 0 }).then(sendResponse, fail);
    return true;
  }
  if (request.type === 'CH_MEM_NOTE') {
    MemStore.note(Array.isArray(request.notes) ? request.notes : []).then(() => sendResponse({ ok: true }), fail);
    return true;
  }
  if (request.type === 'CH_DONE') { notifyDone(sender.tab, request.text).then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_RUN_START') {
    const urls = Array.isArray(request.urls) ? request.urls.filter(isLesson) : [];
    if (!urls.length) { fail(new Error(tr('нет уроков для запуска'))); return; }
    runnerStart(urls, request.windows, request.meta, sender.tab?.id).then(sendResponse, fail);
    return true;
  }
  if (request.type === 'CH_RUN_NEXT') {
    runnerNext(sender.tab?.id, request).then(sendResponse, fail);
    return true;
  }
  if (request.type === 'CH_RUN_FIXED') { withRunner((st) => { st.fixes++; }).then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_RUN_SHOW') { runnerShow(sender.tab?.windowId).then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_RUN_STOP') { runnerStop(sender.tab?.id).then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_RUN_BLOCKED') { runnerBlocked(sender.tab?.id).then(() => sendResponse({ ok: true }), fail); return true; }
  if (request.type === 'CH_RUN_STATE') {
    withRunner((st) => ({
      windows: st.windowIds.length, done: st.done, total: st.total, failed: st.failed,
      left: st.queue.length, stopped: st.stopped, blocked: st.blocked, meta: st.meta,
      mine: slotOfTab(st, sender.tab?.id) !== undefined, // вкладку открыл прогон
      going: Object.values(st.going).filter(Boolean).length, fixes: st.fixes, net: st.net
    })).then(sendResponse, fail);
    return true;
  }
  if (request.type === 'GEMINI_ASK') {
    const thinking = typeof request.thinking === 'number' ? request.thinking : 0;
    const level = Number.isInteger(request.level) ? Math.min(3, Math.max(0, request.level)) : 1;
    loadKeys().then((keys) => {
      const { gemini, ...ext } = keys;
      return ask(gemini, request.prompt, thinking, level, ext, request.image || null, request.hedge !== false);
    }).then(sendResponse, fail);
    return true;
  }
});
