// Озвучить набор вопросов заранее и положить MP3 на сайт.
//   node tools/voice-pack.mjs <id набора> [--voice "имя"] [--model id]
// Ключ ElevenLabs берётся из переменной ELEVENLABS_API_KEY или вводится скрыто.
// Он никуда не записывается и не печатается. Прерванный запуск можно повторить:
// уже озвученные вопросы с тем же текстом пропускаются.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { listVoices, synthesize } from '../js/tts.js';

const ROOT = new URL('../', import.meta.url);
const file = (p) => new URL(p, ROOT);
const readJson = async (p) => JSON.parse(await readFile(file(p), 'utf8'));
const writeJson = (p, v) => writeFile(file(p), JSON.stringify(v, null, 1));

const FORMAT = 'mp3_44100_64';
const BITRATE = 64000;
const FLASH = 'eleven_flash_v2_5';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : ''; };
const packId = args[0];
if (!packId || packId.startsWith('--')) { console.error('Укажите id набора, например: node tools/voice-pack.mjs crypto'); process.exit(1); }

function askHidden(label) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('Нужен терминал для ввода ключа (или задайте ELEVENLABS_API_KEY).');
  stdout.write(label);
  return new Promise((resolve) => {
    let v = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const c of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (c === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); }
        if (c === '\r' || c === '\n') {
          stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); stdout.write('\n');
          resolve(v.trim()); return;
        }
        if (c === '\u007f') v = v.slice(0, -1); else v += c;
      }
    };
    stdin.on('data', onData);
  });
}
async function ask(label) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(label);
  rl.close();
  return a.trim().toLowerCase();
}

const packs = await readJson('data/packs.json');
const entry = packs.find((p) => p.id === packId);
if (!entry) { console.error(`Набора «${packId}» нет в data/packs.json`); process.exit(1); }
const pack = await readJson(entry.file);
const dir = `data/audio/${packId}/`;
await mkdir(file(dir), { recursive: true });
const indexPath = dir + 'index.json';
const index = existsSync(file(indexPath)) ? await readJson(indexPath) : {};

const speech = (t) => t.speech || `${t.question}\n\n${t.answer}`;
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const ready = (t) => index[t.id]?.hash === hash(speech(t)) && existsSync(file(dir + t.id + '.mp3'));
const todo = pack.tracks.filter((t) => !ready(t));
const need = todo.reduce((n, t) => n + speech(t).length, 0);
console.log(`Набор «${pack.title}»: вопросов ${pack.tracks.length}, осталось озвучить ${todo.length} (${need} символов).`);

/** Записать ссылки на готовые MP3 в набор и поднять версию, чтобы приложение их скачало. */
async function finish() {
  let changed = false;
  for (const t of pack.tracks) {
    if (!ready(t)) continue;
    const i = index[t.id];
    const next = { audio: `${dir}${t.id}.mp3`, audioDuration: i.duration, audioVoice: i.voice };
    if (Object.keys(next).some((k) => t[k] !== next[k])) { Object.assign(t, next); changed = true; }
  }
  if (changed) {
    entry.version += 1; pack.version = entry.version;
    await writeJson(entry.file, pack);
    await writeJson('data/packs.json', packs);
  }
  const n = pack.tracks.filter(ready).length;
  console.log(`\nГотово: озвучено ${n} из ${pack.tracks.length}, версия набора ${entry.version}.`);
}

if (todo.length) {
  const key = process.env.ELEVENLABS_API_KEY || (await askHidden('Вставьте ключ ElevenLabs и нажмите Enter (ввод не виден): '));
  if (!key) { console.error('Ключ не введён.'); process.exit(1); }

  let left = null;
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': key } });
    if (r.ok) { const s = await r.json(); left = s.character_limit - s.character_count; }
  } catch { /* покажем без остатка */ }

  let voices;
  try { voices = await listVoices(key); } catch (e) { console.error('Ошибка: ' + e.message); process.exit(1); }
  const own = (v) => v.category === 'generated' || v.category === 'cloned';
  const want = opt('voice').toLowerCase();
  const voice = want ? voices.find((v) => v.name.toLowerCase().includes(want))
    : voices.find((v) => v.ru === 2 && own(v)) || voices.find((v) => v.ru === 2) || voices.find((v) => v.ru);
  if (!voice) { console.error('Русский голос не найден. Голоса: ' + voices.map((v) => v.name).join('; ')); process.exit(1); }

  let model = opt('model') || 'eleven_multilingual_v2';
  console.log(`Голос: ${voice.name}. Модель: ${model}.`);
  console.log(left === null ? 'Остаток символов узнать не удалось (у ключа нет права User → Read).' : `Осталось на балансе: ${left}, нужно: ${need}.`);
  if (left !== null && left < need) console.log('Не хватает: озвучится только часть. Модель Flash обычно тратит вдвое меньше.');
  const a = await ask('Озвучить? y — да, f — моделью Flash (дешевле), Enter — отмена: ');
  if (a === 'f') model = FLASH; else if (!['y', 'yes', 'д', 'да'].includes(a)) { console.log('Отменено, символы не потрачены.'); process.exit(0); }

  let stop = false, n = 0;
  const queue = [...todo];
  const worker = async () => {
    for (let t = queue.shift(); t && !stop; t = queue.shift()) {
      try {
        const blob = await synthesize({ key, voiceId: voice.id, modelId: model, text: speech(t), format: FORMAT });
        const buf = Buffer.from(await blob.arrayBuffer());
        await writeFile(file(dir + t.id + '.mp3'), buf);
        index[t.id] = { hash: hash(speech(t)), voice: voice.name, model, duration: Math.round((buf.length * 8) / BITRATE * 10) / 10 };
        writeFileSync(file(indexPath), JSON.stringify(index, null, 1)); // синхронно: пишут два потока
        console.log(`[${++n}/${todo.length}] ${t.question}`);
      } catch (e) {
        console.error(`Ошибка (${t.id}): ${e.message}`);
        if (e.fatal) stop = true;
      }
    }
  };
  await Promise.all([worker(), worker()]);
}
await finish();
