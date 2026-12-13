// Готовые наборы вопросов и ответов, лежащие на сайте (data/packs.json).
// При запуске приложение добавляет в альманах треки из новых наборов — без импорта.
// Что уже добавлено, запоминается: удалённый вами трек не вернётся.

import * as db from './db.js';

const KEY = 'almanac.packs.v1';

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

/** → { added, updated, titles } */
export async function syncPacks() {
  const result = { added: 0, updated: 0, titles: [] };
  let list;
  try { list = await getJson('data/packs.json'); } catch { return result; } // нет сети — в другой раз
  const state = JSON.parse(localStorage.getItem(KEY) || '{}');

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
    if (addedHere) { result.added += addedHere; result.titles.push(pack.title || p.title); }
  }
  return result;
}
