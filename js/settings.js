// Настройки хранятся в localStorage этого браузера (только на телефоне).

const KEY = 'almanac.settings.v1';

export const PRESETS = [
  {
    name: 'Обычный помощник',
    prompt: 'Ты — дружелюбный и знающий помощник. Отвечай по-русски, ясно и по делу. Если вопрос простой — отвечай коротко.',
  },
  {
    name: 'Учитель английского',
    prompt:
      'Ты — опытный учитель английского языка для русскоязычного ученика. Объясняй по-русски, примеры давай на английском. ' +
      'Исправляй ошибки ученика мягко и объясняй, почему так. Давай 2–3 коротких примера употребления и, где уместно, транскрипцию по-русски. ' +
      'Если на фото текст или задание — разбери его.',
  },
  {
    name: 'Объясни просто',
    prompt: 'Объясняй сложные вещи простыми словами, как увлечённый лектор. Используй аналогии из жизни. Отвечай по-русски.',
  },
];

export const SPEECH_HINT =
  'Ответ будет озвучен голосом и прослушан как аудиотрек. Пиши связным текстом без markdown, таблиц, эмодзи и блоков кода; ' +
  'вместо списков — короткие абзацы. Ссылки и формулы проговаривай словами.';

const DEFAULTS = {
  claudeKey: '',
  model: 'claude-opus-5-5',
  customModel: '',
  effort: 'low',
  systemPrompt: PRESETS[0].prompt,
  speechFriendly: true,
  useContext: true,

  elevenKey: '',
  // Стандартный голос ElevenLabs «Daniel — Steady Broadcaster»: работает через API на бесплатном тарифе
  voiceId: 'onwK4e9ZLuTAKqWW03F9',
  voiceName: 'Daniel - Steady Broadcaster',
  voiceChosen: false, // true — голос выбран вручную, автоподбор его не трогает
  ttsModel: 'eleven_multilingual_v2',
  ttsModels: null,   // [{id, name, maxChars}] — загружается из ElevenLabs
  voices: null,      // [{id, name, preview, labels}]
  autoTts: true,
  readQuestion: true,
  autoPlay: true,

  sortNewest: true,
  almanacFilter: 'all', // 'all' | 'fav'
  autoNext: true,
  loop: true, // плеер по кругу
  rate: 1,
  chatId: '',
};

function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = load();

export function saveSettings(patch) {
  if (patch) Object.assign(settings, patch);
  localStorage.setItem(KEY, JSON.stringify(settings));
}

export function modelId() {
  return settings.model === 'custom' ? settings.customModel.trim() : settings.model;
}

export function systemPrompt() {
  const parts = [settings.systemPrompt.trim()];
  if (settings.speechFriendly) parts.push(SPEECH_HINT);
  return parts.filter(Boolean).join('\n\n');
}

/** Настройки без ключей — для резервной копии. */
export function exportableSettings() {
  const { claudeKey, elevenKey, chatId, voices, ttsModels, ...rest } = settings;
  return rest;
}
