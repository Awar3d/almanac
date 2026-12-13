// Хранилище на телефоне (IndexedDB).
// tracks — текст пары «вопрос–ответ» и метаданные;
// audio  — MP3 каждого трека (ключ = id трека);
// images — фото к вопросу (ключ = id трека, значение = массив Blob).

const DB_NAME = 'almanac';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('tracks')) {
          db.createObjectStore('tracks', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (t) => new Promise((res, rej) => {
  t.oncomplete = () => res();
  t.onerror = () => rej(t.error);
  t.onabort = () => rej(t.error || new Error('Транзакция прервана'));
});

async function read(store, key) {
  const db = await open();
  return req(db.transaction(store).objectStore(store).get(key));
}

export async function getAllTracks() {
  const db = await open();
  const list = await req(db.transaction('tracks').objectStore('tracks').getAll());
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export const getTrack = (id) => read('tracks', id);
export const getAudio = (id) => read('audio', id);
export const getImages = async (id) => (await read('images', id)) || [];

export async function putTrack(track) {
  const db = await open();
  const t = db.transaction('tracks', 'readwrite');
  t.objectStore('tracks').put(track);
  return done(t);
}

export async function updateTrack(id, patch) {
  const db = await open();
  const t = db.transaction('tracks', 'readwrite');
  const s = t.objectStore('tracks');
  let result = null;
  const r = s.get(id);
  r.onsuccess = () => {
    if (!r.result) return;
    result = Object.assign(r.result, patch);
    s.put(result);
  };
  await done(t);
  return result;
}

/** Сохраняет трек целиком: метаданные, фото и (если есть) аудио — одной транзакцией. */
export async function saveFull(track, images, audio) {
  const db = await open();
  const t = db.transaction(['tracks', 'images', 'audio'], 'readwrite');
  t.objectStore('tracks').put(track);
  if (images && images.length) t.objectStore('images').put(images, track.id);
  if (audio) t.objectStore('audio').put(audio, track.id);
  return done(t);
}

export async function putAudio(id, blob) {
  const db = await open();
  const t = db.transaction('audio', 'readwrite');
  t.objectStore('audio').put(blob, id);
  return done(t);
}

export async function deleteTrack(id) {
  const db = await open();
  const t = db.transaction(['tracks', 'images', 'audio'], 'readwrite');
  for (const s of ['tracks', 'images', 'audio']) t.objectStore(s).delete(id);
  return done(t);
}

export async function clearAll() {
  const db = await open();
  const t = db.transaction(['tracks', 'images', 'audio'], 'readwrite');
  for (const s of ['tracks', 'images', 'audio']) t.objectStore(s).clear();
  return done(t);
}

export async function hasTrack(id) {
  const db = await open();
  const n = await req(db.transaction('tracks').objectStore('tracks').count(id));
  return n > 0;
}
