// Озвучка через ElevenLabs. Один ответ = один MP3-файл (один трек).
// Длинный текст режется на куски по предложениям, куски склеиваются в один MP3.

import { stripId3 } from './id3.js';

const BASE = 'https://api.elevenlabs.io';
const FORMAT = 'mp3_44100_128';
export const BITRATE = 128000;

export class TtsError extends Error {
  constructor(message, { fatal = false, retryable = false } = {}) {
    super(message);
    this.fatal = fatal;         // нет смысла озвучивать остальные (ключ, квота)
    this.retryable = retryable;
  }
}

async function httpError(res) {
  let msg = '';
  let status = '';
  try {
    const j = await res.json();
    const d = j.detail ?? j;
    if (typeof d === 'string') msg = d;
    else if (Array.isArray(d)) msg = d.map((x) => x.msg).join('; ');
    else { msg = d?.message || ''; status = d?.status || ''; }
  } catch { /* не JSON */ }
  if (status === 'quota_exceeded') return new TtsError('Закончились символы на балансе ElevenLabs.', { fatal: true });
  if (res.status === 401) return new TtsError('Ключ ElevenLabs не принят: ' + (msg || 'проверьте ключ'), { fatal: true });
  if (res.status === 404) return new TtsError('Голос не найден. Выберите другой в настройках.', { fatal: true });
  if (res.status === 429) return new TtsError('ElevenLabs: слишком много запросов. ' + msg, { retryable: true });
  if (res.status >= 500) return new TtsError('Сервер ElevenLabs недоступен (' + res.status + ').', { retryable: true });
  return new TtsError(msg || 'Ошибка ElevenLabs ' + res.status);
}

async function get(path, key) {
  let res;
  try {
    res = await fetch(BASE + path, { headers: { 'xi-api-key': key } });
  } catch {
    throw new TtsError('Нет связи с ElevenLabs.');
  }
  if (!res.ok) throw await httpError(res);
  return res.json();
}

/** Насколько голос русский: 2 — основной язык русский (или русское название), 1 — русский среди подтверждённых, 0 — нет. */
function isRussian(v) {
  const ru = (s) => /^(ru|rus|russian)(\b|[-_])/i.test(String(s || ''));
  if (ru(v.labels?.language) || ru(v.fine_tuning?.language) || /[а-яё]/i.test(v.name || '')) return 2;
  return v.category !== 'premade' && (v.verified_languages || []).some((l) => ru(l.language)) ? 1 : 0;
}

export async function listVoices(key) {
  const voices = [];
  let token = '';
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ page_size: '100', include_total_count: 'false' });
    if (token) q.set('next_page_token', token);
    const j = await get('/v2/voices?' + q, key);
    for (const v of j.voices || []) {
      voices.push({ id: v.voice_id, name: v.name, preview: v.preview_url || '', labels: v.labels || {}, category: v.category || '', ru: isRussian(v) });
    }
    if (!j.has_more || !j.next_page_token) break;
    token = j.next_page_token;
  }
  return voices;
}

export async function listModels(key) {
  const list = await get('/v1/models', key);
  return (Array.isArray(list) ? list : [])
    .filter((m) => m.can_do_text_to_speech)
    .map((m) => ({
      id: m.model_id,
      name: m.name || m.model_id,
      maxChars: m.max_characters_request_free_user || m.max_characters_request_subscribed_user || 0,
    }));
}

/** Режет текст на куски не длиннее max, по границам абзацев/предложений. */
export function chunkText(text, max = 2500) {
  const units = [];
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.replace(/\s*\n\s*/g, ' ').trim();
    if (!p) continue;
    // режем только по пробелу после конца предложения — «3.14» не разрывается
    const sentences = p.split(/(?<=[.!?…]["»”')\]]*)\s+/).filter(Boolean);
    sentences.forEach((s, i) => {
      const t = s.trim();
      if (t) units.push(t + (i === sentences.length - 1 ? '\n\n' : ' '));
    });
  }
  const chunks = [];
  let cur = '';
  for (const u of units) {
    if (u.trim().length > max) {
      for (const w of u.trim().split(/\s+/)) {
        if (cur.length + w.length + 1 > max && cur.trim()) { chunks.push(cur); cur = ''; }
        cur += w + ' ';
      }
      cur = cur.trimEnd() + '\n\n';
      continue;
    }
    if (cur.length + u.length > max && cur.trim()) { chunks.push(cur); cur = ''; }
    cur += u;
  }
  if (cur.trim()) chunks.push(cur);
  return chunks.map((c) => c.trim()).filter(Boolean);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ttsRequest(key, voiceId, body, format = FORMAT) {
  const url = `${BASE}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${format}`;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify(body),
      });
    } catch {
      if (attempt < 2) { await sleep(2000); continue; }
      throw new TtsError('Нет связи с ElevenLabs.');
    }
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    const err = await httpError(res);
    if (err.retryable && attempt < 2) { await sleep(3000 * (attempt + 1)); continue; }
    throw err;
  }
}

/**
 * @returns {Promise<Blob>} MP3 одного трека
 */
export async function synthesize({ key, voiceId, modelId, text, maxChars, onProgress, format }) {
  if (!key) throw new TtsError('Укажите API-ключ ElevenLabs в настройках.', { fatal: true });
  if (!voiceId) throw new TtsError('Выберите голос в настройках.', { fatal: true });
  if (!text.trim()) throw new TtsError('Нечего озвучивать.');
  const limit = Math.min(maxChars || 2500, 4000);
  const chunks = chunkText(text, limit);
  const stitching = !/v3/.test(modelId); // v3 не поддерживает previous_text/next_text
  const parts = [];
  for (let i = 0; i < chunks.length; i++) {
    onProgress?.(i, chunks.length);
    const body = { text: chunks[i], model_id: modelId };
    if (stitching && chunks.length > 1) {
      if (i > 0) body.previous_text = chunks[i - 1].slice(-600);
      if (i < chunks.length - 1) body.next_text = chunks[i + 1].slice(0, 600);
    }
    const mp3 = await ttsRequest(key, voiceId, body, format);
    parts.push(stripId3(mp3));
  }
  onProgress?.(chunks.length, chunks.length);
  return new Blob(parts, { type: 'audio/mpeg' });
}

/** Сколько символов осталось на балансе; null — у ключа нет права это узнать. */
export async function charsLeft(key) {
  try {
    const res = await fetch(BASE + '/v1/user/subscription', { headers: { 'xi-api-key': key } });
    if (!res.ok) return null;
    const s = await res.json();
    return Number.isFinite(s.character_limit) && Number.isFinite(s.character_count) ? Math.max(0, s.character_limit - s.character_count) : null;
  } catch {
    return null;
  }
}
