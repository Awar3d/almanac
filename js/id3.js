// ID3v2.3-теги для MP3: название = вопрос, текст ответа = «слова песни», фото = обложка.
// Любой музыкальный плеер покажет треки с понятными названиями.

/** Убирает ID3v2 (в начале) и ID3v1 (в конце) — остаются чистые MP3-кадры. */
export function stripId3(input) {
  const u = input instanceof Uint8Array ? input : new Uint8Array(input);
  let off = 0;
  while (u.length - off > 10 && u[off] === 0x49 && u[off + 1] === 0x44 && u[off + 2] === 0x33) {
    const size = ((u[off + 6] & 0x7f) << 21) | ((u[off + 7] & 0x7f) << 14) | ((u[off + 8] & 0x7f) << 7) | (u[off + 9] & 0x7f);
    const footer = u[off + 5] & 0x10 ? 10 : 0;
    off += 10 + size + footer;
  }
  let end = u.length;
  if (end - off >= 128 && u[end - 128] === 0x54 && u[end - 127] === 0x41 && u[end - 126] === 0x47) end -= 128;
  return u.subarray(Math.min(off, end), end);
}

function utf16(str) {
  const out = new Uint8Array(2 + str.length * 2);
  out[0] = 0xff; out[1] = 0xfe; // BOM, little-endian
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    out[2 + i * 2] = c & 0xff;
    out[3 + i * 2] = c >> 8;
  }
  return out;
}

const latin1 = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 0xff);

function concat(arrays) {
  const len = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(len);
  let p = 0;
  for (const a of arrays) { out.set(a, p); p += a.length; }
  return out;
}

function frame(id, data) {
  const h = new Uint8Array(10);
  h.set(latin1(id), 0);
  new DataView(h.buffer).setUint32(4, data.length); // в v2.3 размер кадра — обычный big-endian
  return concat([h, data]);
}

const textFrame = (id, s) => frame(id, concat([Uint8Array.of(1), utf16(s)]));

function langTextFrame(id, s) {
  // USLT/COMM: кодировка, язык, пустое описание (BOM + 00 00), текст
  return frame(id, concat([Uint8Array.of(1), latin1('rus'), utf16(''), Uint8Array.of(0, 0), utf16(s)]));
}

function syncsafe(n) {
  return Uint8Array.of((n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f);
}

/**
 * @param {Blob} audio — MP3
 * @param {{title?:string, artist?:string, album?:string, track?:string, year?:string, lyrics?:string, comment?:string, cover?:Blob}} tags
 * @returns {Promise<Blob>}
 */
export async function tagMp3(audio, tags) {
  const frames = [];
  if (tags.title) frames.push(textFrame('TIT2', tags.title));
  if (tags.artist) frames.push(textFrame('TPE1', tags.artist));
  if (tags.album) frames.push(textFrame('TALB', tags.album));
  if (tags.track) frames.push(textFrame('TRCK', tags.track));
  if (tags.year) frames.push(textFrame('TYER', tags.year));
  if (tags.comment) frames.push(langTextFrame('COMM', tags.comment));
  if (tags.lyrics) frames.push(langTextFrame('USLT', tags.lyrics));
  if (tags.cover && /^image\/(jpeg|png)$/.test(tags.cover.type)) {
    const img = new Uint8Array(await tags.cover.arrayBuffer());
    frames.push(frame('APIC', concat([Uint8Array.of(0), latin1(tags.cover.type), Uint8Array.of(0, 3, 0), img])));
  }
  const body = concat(frames);
  const header = concat([latin1('ID3'), Uint8Array.of(3, 0, 0), syncsafe(body.length)]);
  const raw = stripId3(new Uint8Array(await audio.arrayBuffer()));
  return new Blob([header, body, raw], { type: 'audio/mpeg' });
}
