// Запрос к Claude прямо из браузера (Messages API, потоковый ответ).

import { blobToBase64 } from './image.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2026-10-21';

/** Модели, у которых есть серверный запасной вариант при отказе классификатора. */
function supportsFallback(model) {
  return /^claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/.test(model);
}

export class ClaudeError extends Error {
  constructor(message, { status, retryable } = {}) {
    super(message);
    this.status = status;
    this.retryable = !!retryable;
  }
}

async function describeHttpError(res) {
  let msg = '';
  try {
    const j = await res.json();
    msg = j?.error?.message || '';
  } catch { /* не JSON */ }
  switch (res.status) {
    case 401: return new ClaudeError('Неверный API-ключ Claude. Проверьте его в настройках.', { status: 401 });
    case 403: return new ClaudeError('Доступ запрещён: ' + (msg || 'проверьте ключ и права'), { status: 403 });
    case 404: return new ClaudeError('Модель не найдена: ' + (msg || 'проверьте ID модели'), { status: 404 });
    case 413: return new ClaudeError('Запрос слишком большой (фото?).', { status: 413 });
    case 429: return new ClaudeError('Превышен лимит запросов или закончился баланс. ' + msg, { status: 429, retryable: true });
    case 529: return new ClaudeError('Claude сейчас перегружен. Повторите через минуту.', { status: 529, retryable: true });
    default:
      if (res.status >= 500) return new ClaudeError('Ошибка сервера Claude (' + res.status + '). Повторите.', { status: res.status, retryable: true });
      return new ClaudeError(msg || 'Ошибка ' + res.status, { status: res.status });
  }
}

/**
 * @param {object} o
 * @param {string} o.apiKey
 * @param {string} o.model
 * @param {string} [o.effort]
 * @param {string} [o.system]
 * @param {{question:string, answer:string, imageCount?:number}[]} [o.history] — предыдущие пары чата
 * @param {string} o.question
 * @param {Blob[]} [o.images]
 * @param {(text:string)=>void} [o.onText] — вызывается с накопленным текстом
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{text:string, model:string, stopReason:string, usage:object}>}
 */
export async function askClaude({ apiKey, model, effort, system, history = [], question, images = [], onText, signal }) {
  if (!apiKey) throw new ClaudeError('Укажите API-ключ Claude в настройках.');
  if (!model) throw new ClaudeError('Не выбрана модель.');

  const messages = [];
  for (const h of history) {
    const q = (h.question || '').trim() || 'Вопрос по фото.';
    messages.push({ role: 'user', content: h.imageCount ? q + '\n[к вопросу было приложено фото]' : q });
    messages.push({ role: 'assistant', content: h.answer || '…' });
  }
  const content = [];
  for (const img of images) {
    content.push({ type: 'image', source: { type: 'base64', media_type: img.type || 'image/jpeg', data: await blobToBase64(img) } });
  }
  content.push({ type: 'text', text: question.trim() || 'Что на фото? Объясни.' });
  messages.push({ role: 'user', content });

  const body = { model, max_tokens: 64000, stream: true, messages };
  if (system) body.system = system;
  if (effort) body.output_config = { effort };

  const headers = {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': API_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (supportsFallback(model)) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }

  let res;
  try {
    res = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ClaudeError('Нет связи с Claude. Проверьте интернет.', { retryable: true });
  }
  if (!res.ok) throw await describeHttpError(res);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let text = '';
  let usedModel = model;
  let stopReason = null;
  let usage = {};

  const handle = (ev) => {
    switch (ev.type) {
      case 'message_start':
        usedModel = ev.message?.model || usedModel;
        usage = ev.message?.usage || usage;
        break;
      case 'content_block_delta':
        if (ev.delta?.type === 'text_delta') {
          text += ev.delta.text;
          onText?.(text);
        }
        break;
      case 'message_delta':
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.usage) usage = { ...usage, ...ev.usage };
        break;
      case 'error': {
        const t = ev.error?.type;
        if (t === 'overloaded_error') throw new ClaudeError('Claude сейчас перегружен. Повторите через минуту.', { retryable: true });
        throw new ClaudeError(ev.error?.message || 'Ошибка во время ответа', { retryable: true });
      }
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value.replace(/\r\n/g, '\n');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        handle(ev);
      }
    }
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof ClaudeError) throw e;
    throw new ClaudeError('Связь прервалась во время ответа. Повторите.', { retryable: true });
  }

  if (stopReason === 'refusal') {
    throw new ClaudeError('Claude отказался отвечать на этот запрос. Попробуйте переформулировать.');
  }
  if (!text.trim()) throw new ClaudeError('Пустой ответ. Повторите.', { retryable: true });
  if (stopReason === 'max_tokens') text += '\n\n[ответ обрезан по длине]';
  return { text, model: usedModel, stopReason, usage };
}
