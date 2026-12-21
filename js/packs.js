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
      if (existing) {
        // текст поправили на сайте, а аудио ещё нет — обновим текст
        if (existing.audioStatus !== 'ready' && (existing.question !== t.question || existing.answer !== t.answer)) {
          await db.updateTrack(t.id, { question: t.question, answer: t.answer });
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
