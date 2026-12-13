// Резервная копия одним файлом (.zip) и выгрузка MP3 с понятными названиями.
//
// Структура копии:
//   almanac.json                 — тексты, даты, метаданные, настройки (без ключей)
//   audio/001 - Вопрос….mp3      — треки с ID3-тегами (название = вопрос)
//   images/<id>-0.jpg            — фото к вопросам

import { getAllTracks, getAudio, getImages, saveFull, hasTrack } from './db.js';
import { makeZip, readZip } from './zip.js';
import { tagMp3, stripId3 } from './id3.js';
import { exportableSettings } from './settings.js';
import { trackTitle } from './md.js';

const FORMAT = 'claude-almanac';

function safeName(s, max = 80) {
  const clean = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  return (clean.length > max ? clean.slice(0, max).trim() : clean).replace(/[. ]+$/, '') || 'Без названия';
}
const pad = (n, w) => String(n).padStart(w, '0');
const imgExt = (type) => (type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg');

function mp3Name(t, n, width) {
  return `${pad(n, width)} - ${safeName(trackTitle(t))}.mp3`;
}

function taggedMp3(t, n, total, audio, images) {
  return tagMp3(audio, {
    title: trackTitle(t),
    artist: 'Claude',
    album: 'Альманах',
    track: `${n}/${total}`,
    year: String(new Date(t.createdAt).getFullYear()),
    lyrics: t.answer,
    cover: images[0],
  });
}

export async function buildBackup(onProgress) {
  const tracks = await getAllTracks();
  const width = Math.max(3, String(tracks.length).length);
  const entries = [];
  const records = [];
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    const n = i + 1;
    const date = new Date(t.createdAt);
    const images = await getImages(t.id);
    const audio = await getAudio(t.id);
    const rec = { ...t, images: [], audioFile: null };
    images.forEach((b, k) => {
      const file = `images/${t.id}-${k}.${imgExt(b.type)}`;
      entries.push({ name: file, data: b, date });
      rec.images.push({ file, type: b.type || 'image/jpeg' });
    });
    if (audio) {
      rec.audioFile = 'audio/' + mp3Name(t, n, width);
      entries.push({ name: rec.audioFile, data: await taggedMp3(t, n, tracks.length, audio, images), date });
    }
    records.push(rec);
    onProgress?.(n, tracks.length);
  }
  const json = JSON.stringify({
    format: FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: exportableSettings(),
    tracks: records,
  }, null, 1);
  entries.unshift({ name: 'almanac.json', data: json });
  return makeZip(entries);
}

export async function buildMp3Zip(onProgress) {
  const tracks = await getAllTracks();
  const width = Math.max(3, String(tracks.length).length);
  const entries = [];
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    const audio = await getAudio(t.id);
    if (audio) {
      const images = await getImages(t.id);
      entries.push({
        name: mp3Name(t, i + 1, width),
        data: await taggedMp3(t, i + 1, tracks.length, audio, images),
        date: new Date(t.createdAt),
      });
    }
    onProgress?.(i + 1, tracks.length);
  }
  if (!entries.length) throw new Error('Пока нет ни одного озвученного трека');
  return { blob: await makeZip(entries), count: entries.length };
}

/** Восстановление: добавляет треки, которых ещё нет (по id). Ничего не удаляет. */
export async function importBackup(file, onProgress) {
  const zip = await readZip(file);
  const json = await zip.text('almanac.json');
  if (!json) throw new Error('В архиве нет almanac.json — это не резервная копия альманаха');
  const data = JSON.parse(json);
  if (data.format !== FORMAT || !Array.isArray(data.tracks)) throw new Error('Неизвестный формат резервной копии');

  let added = 0, skipped = 0;
  for (let i = 0; i < data.tracks.length; i++) {
    const rec = data.tracks[i];
    onProgress?.(i + 1, data.tracks.length);
    if (!rec?.id || (await hasTrack(rec.id))) { skipped++; continue; }
    const images = [];
    for (const im of rec.images || []) {
      const b = await zip.blob(im.file, im.type);
      if (b) images.push(b);
    }
    let audio = null;
    if (rec.audioFile) {
      const b = await zip.blob(rec.audioFile);
      if (b) audio = new Blob([stripId3(new Uint8Array(await b.arrayBuffer()))], { type: 'audio/mpeg' });
    }
    const { images: _i, audioFile: _a, ...track } = rec;
    track.imageCount = images.length;
    track.audioStatus = audio ? 'ready' : 'none';
    track.audioError = '';
    await saveFull(track, images, audio);
    added++;
  }
  return { added, skipped, settings: data.settings || null };
}
