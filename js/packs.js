// Готовые наборы вопросов и ответов, лежащие на сайте (data/packs.json).
// При запуске приложение добавляет в альманах треки из новых наборов — без импорта.
// Что уже добавлено, запоминается: удалённый вами трек не вернётся.
// Набор, убранный из packs.json, удаляется из альманаха вместе со своими вопросами.

import * as db from './db.js';

const KEY = 'almanac.packs.v1';

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

/** → { added, updated, removed, removedIds, titles } */
export async function syncPacks() {
  const result = { added: 0, updated: 0, removed: 0, removedIds: [], titles: [], packIds: [] };
  let list;
  try { list = await getJson('data/packs.json'); } catch { return result; } // нет сети — в другой раз
  if (!Array.isArray(list)) return result;
  const state = JSON.parse(localStorage.getItem(KEY) || '{}');

  // наборы, которых больше нет на сайте, — удалить их вопросы
  const listed = new Set(list.map((p) => p.id));
  const gone = new Set(Object.keys(state).filter((id) => !listed.has(id)));
  if (gone.size) {
    for (const t of await db.getAllTracks()) {
      if (t.pack && gone.has(t.pack)) { await db.deleteTrack(t.id); result.removedIds.push(t.id); }
    }
    for (const id of gone) delete state[id];
    localStorage.setItem(KEY, JSON.stringify(state));
    result.removed = result.removedIds.length;
  }

  for (const p of list) {
    const st = state[p.id] || { version: 0, ids: [] };
    if (st.version >= p.version) continue;
    let pack;
    try { pack = await getJson(p.file); } catch { continue; }
    const known = new Set(st.ids);
    const base = Date.parse(pack.createdAt) || Date.now();
    let addedHere = 0;
    for (const [i, t] of pack.tracks.entries()) {
      const existing = await db.getTrack(t.id);
      const extra = {
        note: t.note || '',               // где встречается вопрос: «билет 1, билет 11»
        speech: t.speech || '',           // текст для голоса (формулы словами)
        audioUrl: t.audio || '',          // готовая озвучка на сайте
        audioDuration: t.audioDuration || 0,
        audioVoice: t.audioVoice || '',
      };
      if (existing) {
        // текст поправили на сайте, а аудио ещё нет — обновим текст
        const next = existing.audioStatus === 'ready' ? extra : { ...extra, question: t.question, answer: t.answer };
        if (Object.keys(next).some((k) => (existing[k] || '') !== (next[k] || ''))) {
          await db.updateTrack(t.id, next);
          result.updated++;
        }
      } else if (!known.has(t.id)) {
        await db.putTrack({
          id: t.id,
          chatId: 'pack-' + p.id,
          createdAt: base + i * 1000,
          question: t.question,
          answer: t.answer,
          model: pack.title || p.title,
          pack: p.id,
          imageCount: 0,
          audioStatus: 'none',
          audioError: '',
          ...extra,
        });
        addedHere++;
      }
      known.add(t.id);
    }
    state[p.id] = { version: p.version, ids: [...known] };
    localStorage.setItem(KEY, JSON.stringify(state));
    if (addedHere) { result.added += addedHere; result.titles.push(pack.title || p.title); result.packIds.push(p.id); }
  }
  return result;
}

/**
 * Скачать на телефон готовую озвучку наборов (track.audioUrl), чтобы она играла без сети.
 * Уже озвученные треки не трогаем; прерванная загрузка продолжится при следующем запуске.
 * onTrack(id, patch) — сохранить состояние трека. → { total, done }
 */
export async function fetchPackAudio(list, onTrack) {
  const jobs = list.filter((t) => t.audioUrl && t.audioStatus !== 'ready' && t.audioStatus !== 'pending');
  const total = jobs.length;
  let done = 0;
  const worker = async () => {
    for (let t = jobs.shift(); t; t = jobs.shift()) {
      try {
        const res = await fetch(t.audioUrl);
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        const now = await db.getTrack(t.id);
        if (!buf.byteLength || !now || now.audioStatus === 'ready' || now.audioStatus === 'pending') continue; // удалили или озвучили сами
        await db.putAudio(t.id, new Blob([buf], { type: 'audio/mpeg' }));
        await onTrack(t.id, { audioStatus: 'ready', audioError: '', duration: t.audioDuration, audioSize: buf.byteLength, voiceName: t.audioVoice });
        done++;
      } catch { /* нет сети — догрузим в другой раз */ }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { total, done };
}
