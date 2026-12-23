import * as db from './db.js';
import { settings, saveSettings, modelId, systemPrompt, PRESETS } from './settings.js';
import { askClaude } from './claude.js';
import { synthesize, listVoices, listModels, BITRATE, charsLeft } from './tts.js';
import { Player } from './player.js';
import { prepareImage } from './image.js';
import { renderMarkdown, stripMarkdown, esc, trackTitle } from './md.js';
import { buildBackup, buildMp3Zip, importBackup } from './backup.js';
import { syncPacks, fetchPackAudio } from './packs.js';

const APP_VERSION = '1.0.0';
const MAX_IMAGES = 5;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- состояние
let tracks = [];                 // все треки, по возрастанию даты
const imageUrls = new Map();     // id трека -> [objectURL]
let pending = [];                // прикреплённые фото: [{blob, url}]
let streaming = null;            // {controller}
let currentTab = 'chat';
let openTrackId = null;
const ttsQueue = [];
const TTS_PARALLEL = 2;          // столько вопросов озвучиваем одновременно
let ttsWorkers = 0;
let ttsTotal = 0, ttsOk = 0;     // счётчик текущей озвучки
let ttsError = '';               // последняя ошибка текущей озвучки
const ttsProgress = new Map();   // id -> «2/5»
const player = new Player();

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const byId = (id) => tracks.find((t) => t.id === id);
// Нумерация — своя у каждого набора вопросов (и отдельная у вопросов из чата),
// чтобы номер совпадал с номером вопроса в билетах.
function groupNumbers() {
  const count = new Map(), nums = new Map();
  for (const t of tracks) {
    const g = t.pack || '';
    const n = (count.get(g) || 0) + 1;
    count.set(g, n);
    nums.set(t.id, n);
  }
  return nums;
}
const numberOf = (id) => groupNumbers().get(id) || 0;

/** Наборы вопросов в альманахе: [{ id, title, count }] (вопросы из чата — id ''). */
function trackGroups() {
  const m = new Map();
  for (const t of tracks) {
    const id = t.pack || '';
    if (!m.has(id)) m.set(id, { id, title: id ? String(t.model || id).replace(/\s+—.*$/, '') : 'Мои вопросы', count: 0 });
    m.get(id).count++;
  }
  return [...m.values()];
}

// ---------------------------------------------------------------- утилиты UI
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

let toastTimer = 0;
function toast(text, ms = 2800) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

/** Диалог с кнопками. Возвращает value нажатой кнопки (null — отмена). */
function ask(text, buttons) {
  return new Promise((resolve) => {
    const box = $('dialog');
    $('dialog-text').textContent = text;
    const wrap = $('dialog-buttons');
    wrap.innerHTML = '';
    for (const b of buttons) {
      const btn = el('button', b.primary ? 'btn-primary' : 'btn' + (b.danger ? ' danger' : ''), esc(b.label));
      btn.onclick = () => { box.classList.add('hidden'); resolve(b.value); };
      wrap.append(btn);
    }
    box.onclick = (e) => { if (e.target === box) { box.classList.add('hidden'); resolve(null); } };
    box.classList.remove('hidden');
  });
}
const confirmAsk = (text, ok = 'Да', danger = false) =>
  ask(text, [{ label: ok, value: true, primary: !danger, danger }, { label: 'Отмена', value: false }]);

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
function fmtDate(ts) {
  const d = new Date(ts), now = new Date();
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return 'сегодня ' + time;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'вчера ' + time;
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}
function fmtSize(b) {
  if (b < 1024 * 1024) return Math.max(1, Math.round(b / 1024)) + ' КБ';
  if (b < 1024 ** 3) return (b / 1024 / 1024).toFixed(1) + ' МБ';
  return (b / 1024 ** 3).toFixed(2) + ' ГБ';
}
const stamp = () => new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
  speak: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>',
  retry: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 3-6.2M4 4v4h4"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/></svg>',
};

async function imagesOf(id) {
  if (!imageUrls.has(id)) {
    const blobs = await db.getImages(id);
    imageUrls.set(id, blobs.map((b) => URL.createObjectURL(b)));
  }
  return imageUrls.get(id);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Скопировано');
  } catch {
    toast('Не удалось скопировать');
  }
}

// ---------------------------------------------------------------- вкладки
function showTab(name) {
  currentTab = name;
  if (name !== 'settings' && settings.lastTab !== name) saveSettings({ lastTab: name }); // откроется там же
  for (const s of ['chat', 'almanac', 'settings']) $('screen-' + s).classList.toggle('hidden', s !== name);
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  if (name === 'almanac') renderAlmanac();
  if (name === 'settings') refreshDataInfo();
  if (name === 'chat') scrollChat(true);
}

// ---------------------------------------------------------------- ЧАТ
const chatTracks = () => tracks.filter((t) => t.chatId === settings.chatId);

function scrollChat(force) {
  const s = $('chat-scroll');
  if (force || s.scrollHeight - s.scrollTop - s.clientHeight < 160) s.scrollTop = s.scrollHeight;
}

function userBubble(text, urls) {
  const b = el('div', 'msg user');
  if (urls?.length) b.append(el('div', 'imgs', urls.map((u) => `<img src="${u}" alt="">`).join('')));
  if (text) b.append(document.createTextNode(text));
  return b;
}

function audioActions(t) {
  const isCur = player.currentId === t.id;
  switch (t.audioStatus) {
    case 'ready':
      return isCur && player.playing
        ? `<button class="primary" data-act="toggle">${ICON.pause} Пауза</button>`
        : `<button class="primary" data-act="play">${ICON.play} Слушать${t.duration ? ' · ' + fmtTime(t.duration) : ''}</button>`;
    case 'pending': {
      const p = ttsProgress.get(t.id);
      return `<span class="status">🔊 Озвучивается${p ? ' ' + p : '…'}</span>`;
    }
    case 'error':
      return `<button data-act="tts">${ICON.retry} Озвучить снова</button><span class="status">${esc(t.audioError || 'ошибка')}</span>`;
    default:
      return `<button data-act="tts">${ICON.speak} Озвучить</button>`;
  }
}

function botBubble(t) {
  const b = el('div', 'msg bot');
  b.dataset.id = t.id;
  b.append(el('div', 'md', renderMarkdown(t.answer)));
  const a = el('div', 'msg-actions');
  a.dataset.actions = t.id;
  a.innerHTML = msgActions(t);
  b.append(a);
  return b;
}

function msgActions(t) {
  return audioActions(t) + `<button data-act="copy">${ICON.copy}</button>` + favBtn(t);
}
function favBtn(t) {
  return `<button class="fav-btn${t.fav ? ' on' : ''}" data-act="star" aria-label="${t.fav ? 'Убрать из избранного' : 'В избранное'}">${ICON.star}</button>`;
}

/** Добавить в избранное / убрать. */
async function toggleFav(id) {
  const t = byId(id);
  if (!t) return;
  t.fav = !t.fav;
  await db.updateTrack(id, { fav: t.fav });
  toast(t.fav ? '★ Добавлено в избранное' : 'Убрано из избранного', 1800);
  document.querySelectorAll(`[data-actions="${id}"]`).forEach((a) => { a.innerHTML = msgActions(t); });
  renderAlmanac();
  if (openTrackId === id) renderTrackSheet();
}

function renderChat() {
  const list = $('chat-list');
  list.innerHTML = '';
  const items = chatTracks();
  for (const t of items) {
    const u = userBubble(t.question, imageUrls.get(t.id));
    if (t.imageCount && !imageUrls.has(t.id)) {
      imagesOf(t.id).then((urls) => u.replaceWith(userBubble(t.question, urls)));
    }
    list.append(u, botBubble(t));
  }
  $('chat-empty').classList.toggle('hidden', items.length > 0 || !!streaming);
  scrollChat(true);
}

function refreshActions(id) {
  const t = byId(id);
  if (!t) return;
  document.querySelectorAll(`[data-actions="${id}"]`).forEach((a) => {
    a.innerHTML = msgActions(t);
  });
}

function autosize() {
  const i = $('input');
  i.style.height = 'auto';
  i.style.height = Math.min(i.scrollHeight, 140) + 'px';
}

function renderAttachments() {
  const box = $('attachments');
  box.innerHTML = '';
  pending.forEach((p, i) => {
    const a = el('div', 'att', `<img src="${p.url}" alt=""><button aria-label="Убрать">×</button>`);
    a.querySelector('button').onclick = () => {
      URL.revokeObjectURL(p.url);
      pending.splice(i, 1);
      renderAttachments();
    };
    box.append(a);
  });
}

async function addFiles(files) {
  for (const f of files) {
    if (pending.length >= MAX_IMAGES) { toast(`Не больше ${MAX_IMAGES} фото за раз`); break; }
    try {
      const blob = await prepareImage(f);
      pending.push({ blob, url: URL.createObjectURL(blob) });
    } catch (e) {
      toast('Фото не открылось: ' + e.message);
    }
  }
  renderAttachments();
}

function setSending(on) {
  $('btn-send').classList.toggle('hidden', on);
  $('btn-stop').classList.toggle('hidden', !on);
}

async function send() {
  if (streaming) return;
  const question = $('input').value.trim();
  const images = pending.map((p) => p.blob);
  const urls = pending.map((p) => p.url);
  if (!question && !images.length) return;
  if (!settings.claudeKey) {
    toast('Сначала укажите API-ключ Claude');
    showTab('settings');
    $('s-claudeKey').focus();
    return;
  }
  const model = modelId();
  const history = settings.useContext ? chatTracks().slice(-20) : [];

  $('input').value = '';
  autosize();
  pending = [];
  renderAttachments();
  $('chat-empty').classList.add('hidden');

  const list = $('chat-list');
  list.querySelectorAll('.failed, .msg.error').forEach((n) => n.remove());
  const uEl = userBubble(question, urls);
  const bEl = el('div', 'msg bot');
  const md = el('div', 'md typing');
  bEl.append(md);
  list.append(uEl, bEl);
  scrollChat(true);

  const controller = new AbortController();
  streaming = { controller };
  setSending(true);
  let raf = 0;
  let latest = '';
  const restoreDraft = () => {
    $('input').value = question;
    autosize();
    pending = images.map((b, i) => ({ blob: b, url: urls[i] }));
    renderAttachments();
  };

  try {
    const res = await askClaude({
      apiKey: settings.claudeKey,
      model,
      effort: settings.effort,
      system: systemPrompt(),
      history,
      question,
      images,
      signal: controller.signal,
      onText: (text) => {
        latest = text;
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; md.innerHTML = renderMarkdown(latest); scrollChat(); });
      },
    });
    cancelAnimationFrame(raf);
    const track = {
      id: uid(),
      chatId: settings.chatId,
      createdAt: Date.now(),
      question,
      answer: res.text,
      model: res.model,
      imageCount: images.length,
      audioStatus: 'none',
      audioError: '',
    };
    await db.saveFull(track, images);
    tracks.push(track);
    imageUrls.set(track.id, urls);
    navigator.storage?.persist?.();
    uEl.remove();
    bEl.remove();
    list.append(userBubble(question, urls), botBubble(track));
    scrollChat();
    if (settings.autoTts) {
      if (settings.elevenKey && settings.voiceId) enqueueTts(track.id, { autoplay: settings.autoPlay });
      else toast('Для озвучки укажите ключ ElevenLabs и голос в настройках', 4000);
    }
  } catch (e) {
    cancelAnimationFrame(raf);
    if (e.name === 'AbortError') {
      uEl.remove();
      bEl.remove();
      restoreDraft();
      toast('Остановлено — вопрос вернулся в поле ввода');
    } else {
      md.classList.remove('typing');
      bEl.classList.add('error');
      uEl.classList.add('failed');
      md.innerHTML = '<p>⚠️ ' + esc(e.message) + '</p><p class="muted small">Вопрос вернулся в поле ввода — можно отправить снова.</p>';
      restoreDraft();
    }
  } finally {
    streaming = null;
    setSending(false);
    if (!list.children.length) $('chat-empty').classList.remove('hidden');
  }
}

function newChat() {
  if (!chatTracks().length) { toast('Это уже новый чат'); return; }
  saveSettings({ chatId: uid() });
  renderChat();
  toast('Новый чат. Прошлые ответы — в альманахе');
}

// ---------------------------------------------------------------- ОЗВУЧКА
function ttsText(t) {
  if (t.speech) return settings.readQuestion ? t.speech : t.speech.split('\n\n').slice(1).join('\n\n'); // первая часть — вопрос
  let q = stripMarkdown(t.question || '');
  if (q && !/[.!?…:]$/.test(q)) q += '.';
  const a = stripMarkdown(t.answer || '');
  return settings.readQuestion && q ? `${q}\n\n${a}` : a;
}

async function setTrack(id, patch) {
  const t = byId(id);
  if (t) Object.assign(t, patch);
  await db.updateTrack(id, patch);
  refreshTrackUI(id);
}

function enqueueTts(id, { autoplay = false } = {}) {
  if (ttsQueue.some((j) => j.id === id)) return;
  if (!settings.elevenKey || !settings.voiceId) {
    toast('Укажите ключ ElevenLabs и выберите голос в настройках');
    return;
  }
  ttsQueue.push({ id, autoplay });
  ttsTotal++;
  setTrack(id, { audioStatus: 'pending', audioError: '' });
  if (ttsWorkers < TTS_PARALLEL) runTts();
}

// Пока идёт озвучка, экран не гаснет: иначе телефон приостановит приложение.
let wakeLock = null;
async function keepAwake() {
  if (!ttsWorkers || wakeLock || document.hidden) return;
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (!lock) return;
    if (!ttsWorkers) { lock.release(); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  } catch { /* не поддерживается или режим экономии заряда */ }
}
document.addEventListener('visibilitychange', keepAwake);

/** Снять с очереди всё, что ещё не начали озвучивать. */
async function stopTts() {
  const rest = ttsQueue.splice(0);
  ttsTotal -= rest.length;
  for (const j of rest) await setTrack(j.id, { audioStatus: 'none' });
}

async function runTts() {
  ttsWorkers++;
  keepAwake();
  while (ttsQueue.length) {
    const job = ttsQueue.shift();
    const t = byId(job.id);
    if (!t) continue;
    try {
      const model = (settings.ttsModels || []).find((m) => m.id === settings.ttsModel);
      const blob = await synthesize({
        key: settings.elevenKey,
        voiceId: settings.voiceId,
        modelId: settings.ttsModel,
        text: ttsText(t),
        maxChars: model?.maxChars,
        onProgress: (i, n) => {
          ttsProgress.set(t.id, n > 1 ? `${Math.min(i + 1, n)}/${n}` : '');
          refreshTrackUI(t.id);
        },
      });
      if (!byId(t.id)) continue; // удалили, пока озвучивали
      await db.putAudio(t.id, blob);
      ttsProgress.delete(t.id);
      await setTrack(t.id, {
        audioStatus: 'ready',
        audioError: '',
        duration: (blob.size * 8) / BITRATE,
        audioSize: blob.size,
        voiceName: settings.voiceName,
      });
      ttsOk++;
      if (player.currentId === t.id) await player.refresh(t.id);
      else if (job.autoplay && !player.playing) playFromChat(t.id);
    } catch (e) {
      ttsProgress.delete(t.id);
      await setTrack(t.id, { audioStatus: 'error', audioError: e.message });
      ttsError = e.message;
      toast('Озвучка: ' + e.message, 4500);
      if (e.fatal) await stopTts();
    }
  }
  if (--ttsWorkers) return;
  if (ttsOk && (ttsTotal > 1 || ttsOk > 1)) toast(`Озвучено: ${ttsOk}.` + (ttsError ? ' ' + ttsError : ''), ttsError ? 8000 : 5000);
  ttsTotal = ttsOk = 0;
  ttsError = '';
  wakeLock?.release();
  updateVoiceBar();
  if (currentTab === 'settings') refreshDataInfo();
}

function refreshTrackUI(id) {
  refreshActions(id);
  if (currentTab === 'almanac') {
    const li = document.querySelector(`.track[data-id="${id}"]`);
    if (li && byId(id)) li.outerHTML = trackLi(byId(id), numberOf(id));
    updateVoiceBar();
  }
  if (openTrackId === id) renderTrackSheet();
}

// ---------------------------------------------------------------- ВОСПРОИЗВЕДЕНИЕ
// Очередь играет по кругу: после последнего вопроса — снова первый.
// На каждом новом круге список берётся заново (source), чтобы учесть изменения избранного.
function playFromChat(id) {
  // очередь — вопросы этого чата по порядку
  const source = { kind: 'chat', chatId: byId(id)?.chatId };
  player.play(id, queueFor(source), source);
}

function playFromAlmanac(id) {
  const source = almanacView();
  player.play(id, queueFor(source), source);
}

function queueFor(s) {
  if (s.kind === 'chat') return tracks.filter((t) => t.chatId === s.chatId).map((t) => t.id);
  return listFor(s).map((t) => t.id);
}
player.resolveQueue = queueFor;

player.describe = (t) => {
  const n = numberOf(t.id);
  return { title: trackTitle(t), artist: 'Claude', album: n ? `Альманах · №${n}` : 'Альманах' };
};

function updatePlayerUI() {
  const t = player.track;
  $('mini-player').classList.toggle('hidden', !t);
  document.querySelectorAll('#mini-play, #ps-play').forEach((b) => b.classList.toggle('playing', player.playing));
  if (t) {
    const n = numberOf(t.id);
    const title = trackTitle(t);
    $('mini-title').textContent = (n && !/^\d+[.)]\s/.test(title) ? n + '. ' : '') + title; // у вопросов из наборов номер уже есть
    $('ps-title').textContent = trackTitle(t);
    $('ps-meta').textContent = [fmtDate(t.createdAt), t.voiceName].filter(Boolean).join(' · ');
    $('ps-position').textContent = player.queue.length > 1 ? `${player.index + 1} из ${player.queue.length}` : '';
    const cover = $('ps-cover');
    cover.textContent = n || '♪';
    cover.style.backgroundImage = '';
    if (t.imageCount) {
      imagesOf(t.id).then((urls) => {
        if (player.currentId === t.id && urls[0]) {
          cover.style.backgroundImage = `url("${urls[0]}")`;
          cover.textContent = '';
        }
      });
    }
  }
  $('ps-rate').textContent = String(player.rate).replace('.', ',') + '×';
  $('ps-autonext').textContent = 'По кругу: ' + (player.loop ? 'вкл' : 'выкл');
  updateTime();
}

let seeking = false;
function updateTime() {
  const a = player.audio;
  const d = a.duration, c = a.currentTime;
  const p = isFinite(d) && d > 0 ? c / d : 0;
  $('mini-progress-bar').style.width = p * 100 + '%';
  if (!seeking) $('ps-seek').value = Math.round(p * 1000);
  $('ps-cur').textContent = fmtTime(c);
  $('ps-dur').textContent = fmtTime(d);
}

function refreshPlayingMarks() {
  // чат
  for (const t of chatTracks()) refreshActions(t.id);
  // альманах
  if (currentTab === 'almanac') {
    document.querySelectorAll('.track').forEach((li) => {
      const id = li.dataset.id;
      const cur = id === player.currentId;
      li.classList.toggle('current', cur);
      li.querySelector('.num').innerHTML = cur ? eqHtml() : numberOf(id);
    });
  }
  if (openTrackId) renderTrackSheet();
}

player.addEventListener('change', () => { updatePlayerUI(); refreshPlayingMarks(); });
player.addEventListener('state', () => { updatePlayerUI(); refreshPlayingMarks(); });
player.addEventListener('time', updateTime);
player.addEventListener('end', () => { updatePlayerUI(); refreshPlayingMarks(); });
player.addEventListener('error', (e) => {
  const err = e.detail;
  if (err?.name === 'NotAllowedError') toast('Нажмите ▶, чтобы начать воспроизведение');
  else toast('Не удалось воспроизвести трек');
});

// ---------------------------------------------------------------- АЛЬМАНАХ
/** Что сейчас показано в альманахе: раздел, поиск, порядок. */
function almanacView() {
  return { kind: 'almanac', filter: settings.almanacFilter || 'all', q: $('search').value.trim().toLowerCase(), newest: !!settings.sortNewest };
}
function listFor(v) {
  let list = tracks;
  if (v.filter === 'fav') list = list.filter((t) => t.fav);
  else if (v.filter.startsWith('pack:')) list = list.filter((t) => (t.pack || '') === v.filter.slice(5));
  const ticket = v.q.match(/^билет\s*№?\s*(\d+)$/); // «билет 7» — только вопросы этого билета
  if (ticket) list = list.filter((t) => (t.note || '').split(', ').includes('билет ' + ticket[1]));
  else if (v.q) list = list.filter((t) => (t.question + '\n' + t.answer).toLowerCase().includes(v.q));
  return v.newest ? [...list].reverse() : list;
}
function almanacList() {
  return listFor(almanacView());
}

const eqHtml = () => `<span class="eq ${player.playing ? '' : 'paused'}"><i></i><i></i><i></i></span>`;

function trackLi(t, n) {
  const cur = player.currentId === t.id;
  let status = '';
  if (t.audioStatus === 'ready') status = fmtTime(t.duration);
  else if (t.audioStatus === 'pending') status = 'озвучивается' + (ttsProgress.get(t.id) ? ' ' + ttsProgress.get(t.id) : '…');
  else if (t.audioStatus === 'error') status = 'ошибка озвучки';
  else status = 'без звука';
  const meta = [t.note || fmtDate(t.createdAt), status, t.imageCount ? '📷' : ''].filter(Boolean).join(' · ');
  return `<li class="track${cur ? ' current' : ''}" data-id="${t.id}">
    <div class="num">${cur ? eqHtml() : n}</div>
    <div class="info"><div class="q">${esc(trackTitle(t))}</div><div class="meta">${esc(meta)}</div></div>
    <button class="icon-btn fav-btn${t.fav ? ' on' : ''}" data-act="star" aria-label="${t.fav ? 'Убрать из избранного' : 'В избранное'}">${ICON.star}</button>
    <button class="icon-btn more" data-act="more" aria-label="Подробнее">${ICON.more}</button>
  </li>`;
}

function renderFilterRow() {
  const groups = trackGroups();
  const f = settings.almanacFilter || 'all';
  if (f.startsWith('pack:') && (groups.length < 2 || !groups.some((g) => 'pack:' + g.id === f))) saveSettings({ almanacFilter: 'all' });
  const favCount = tracks.filter((t) => t.fav).length;
  const seg = (filter, label, n) =>
    `<button class="seg${(settings.almanacFilter || 'all') === filter ? ' on' : ''}" data-filter="${esc(filter)}">${esc(label)} <span>${n || ''}</span></button>`;
  $('almanac-filter').innerHTML = seg('all', 'Все', tracks.length) + seg('fav', '★ Избранное', favCount)
    + (groups.length > 1 ? groups.map((g) => seg('pack:' + g.id, g.title, g.count)).join('') : '');
  // выбранная вкладка должна быть видна, даже если ряд прокручен
  const row = $('almanac-filter'), on = row.querySelector('.seg.on');
  if (on) {
    const r = row.getBoundingClientRect(), b = on.getBoundingClientRect();
    if (b.right > r.right) row.scrollLeft += b.right - r.right + 12;
    else if (b.left < r.left) row.scrollLeft -= r.left - b.left + 12;
  }
  return favCount;
}

function renderAlmanac() {
  const favCount = renderFilterRow();
  const list = almanacList();
  const nums = groupNumbers();
  $('almanac-count').textContent = tracks.length ? String(tracks.length) : '';
  $('btn-sort').textContent = settings.sortNewest ? '↓ Сначала новые' : '↑ Сначала старые';
  $('track-list').innerHTML = list.map((t) => trackLi(t, nums.get(t.id))).join('');
  const empty = !list.length;
  $('almanac-empty').classList.toggle('hidden', !empty);
  $('almanac-empty-text').textContent =
    settings.almanacFilter === 'fav' && !favCount ? 'В избранном пока пусто. Нажмите ☆ у вопроса, чтобы добавить его сюда.'
    : tracks.length ? 'Ничего не найдено.' : 'Пока пусто. Задайте первый вопрос в чате.';
  updateVoiceBar(list);
}

/** Без звука в открытом списке. Готовую озвучку с сайта (audioUrl) не считаем: она скачается сама. */
const needsVoice = (t) => t.audioStatus !== 'ready' && t.audioStatus !== 'pending' && !t.audioUrl;

/** Кнопка «Озвучить все» / ход озвучки над списком. */
function updateVoiceBar(list = almanacList()) {
  const n = list.filter(needsVoice).length;
  const busy = ttsWorkers > 0;
  $('btn-play-all').disabled = !list.some((t) => t.audioStatus === 'ready');
  $('voice-bar').classList.toggle('hidden', !busy && !n);
  $('btn-voice-all').classList.toggle('hidden', busy);
  $('voice-progress').classList.toggle('hidden', !busy);
  $('btn-voice-all').textContent = `Озвучить все (${n})`;
  $('voice-progress-text').textContent = `Озвучено ${ttsOk} из ${ttsTotal}`;
  $('btn-voice-stop').disabled = !ttsQueue.length;
}

// ---------------------------------------------------------------- КАРТОЧКА ТРЕКА
function openSheet(id) {
  $(id).classList.remove('hidden');
  if (!history.state?.sheet) history.pushState({ sheet: true }, '');
}

function hideSheets() {
  openTrackId = null;
  $('track-sheet').classList.add('hidden');
  $('player-sheet').classList.add('hidden');
}

async function openTrack(id) {
  openTrackId = id;
  openSheet('track-sheet');
  renderTrackSheet();
  $('ts-body').scrollTop = 0;
}

function closeSheets() {
  hideSheets();
  if (history.state?.sheet) history.back();
}

function renderTrackSheet() {
  const t = byId(openTrackId);
  if (!t) { closeSheets(); return; }
  $('ts-num').textContent = `Трек №${numberOf(t.id)}`;
  $('ts-fav').innerHTML = ICON.star + (t.fav ? ' В избранном' : ' В избранное');
  $('ts-fav').classList.toggle('on', !!t.fav);
  const meta = [t.note || fmtDate(t.createdAt), t.model, t.voiceName, t.audioStatus === 'ready' ? fmtTime(t.duration) : ''].filter(Boolean).join(' · ');
  const body = $('ts-body');
  const keepScroll = body.scrollTop;
  body.innerHTML = `<h2>${esc(t.question || trackTitle(t))}</h2>
    <div class="imgs" id="ts-imgs"></div>
    <div class="meta">${esc(meta)}</div>
    <div class="md">${renderMarkdown(t.answer)}</div>`;
  body.scrollTop = keepScroll;
  if (t.imageCount) {
    imagesOf(t.id).then((urls) => {
      const box = $('ts-imgs');
      if (box && openTrackId === t.id) box.innerHTML = urls.map((u) => `<img src="${u}" alt="">`).join('');
    });
  }
  const isCur = player.currentId === t.id;
  let main;
  if (t.audioStatus === 'ready') {
    main = isCur && player.playing
      ? `<button class="btn-primary" data-ts="toggle">❚❚ Пауза</button>`
      : `<button class="btn-primary" data-ts="play">▶ Слушать</button>`;
  } else if (t.audioStatus === 'pending') {
    main = `<button class="btn-primary" disabled>Озвучивается${ttsProgress.get(t.id) ? ' ' + ttsProgress.get(t.id) : '…'}</button>`;
  } else {
    main = `<button class="btn-primary" data-ts="tts">🔊 Озвучить</button>`;
  }
  $('ts-actions').innerHTML = main +
    (t.audioStatus === 'ready' ? `<button class="btn" data-ts="retts">Озвучить заново</button>` : `<button class="btn" data-ts="chat">Открыть в чате</button>`) +
    `<button class="btn" data-ts="copy">Копировать ответ</button>` +
    (t.audioStatus === 'ready' ? `<button class="btn" data-ts="chat">Открыть в чате</button>` : '') +
    `<button class="btn danger" data-ts="delete">Удалить</button>`;
}

async function trackSheetAction(act) {
  const t = byId(openTrackId);
  if (!t) return;
  switch (act) {
    case 'play':
      if (currentTab === 'almanac') playFromAlmanac(t.id); else playFromChat(t.id);
      break;
    case 'toggle': player.toggle(); break;
    case 'tts': enqueueTts(t.id); break;
    case 'retts':
      if (await confirmAsk('Озвучить заново текущим голосом? Это снова потратит символы ElevenLabs.', 'Озвучить')) enqueueTts(t.id);
      break;
    case 'copy': copyText(t.answer); break;
    case 'chat':
      saveSettings({ chatId: t.chatId });
      closeSheets();
      renderChat();
      showTab('chat');
      break;
    case 'delete':
      if (await confirmAsk('Удалить этот трек вместе с аудио и фото?', 'Удалить', true)) await removeTrack(t.id);
      break;
  }
}

async function removeTrack(id) {
  player.remove(id);
  await db.deleteTrack(id);
  tracks = tracks.filter((t) => t.id !== id);
  (imageUrls.get(id) || []).forEach((u) => URL.revokeObjectURL(u));
  imageUrls.delete(id);
  closeSheets();
  renderChat();
  if (currentTab === 'almanac') renderAlmanac();
  toast('Удалено');
}

// ---------------------------------------------------------------- НАСТРОЙКИ
const BOUND = ['claudeKey', 'customModel', 'effort', 'systemPrompt', 'speechFriendly', 'useContext', 'elevenKey', 'autoTts', 'readQuestion', 'autoPlay'];

function fillSettings() {
  for (const k of BOUND) {
    const i = $('s-' + k);
    if (i.type === 'checkbox') i.checked = !!settings[k];
    else i.value = settings[k] ?? '';
  }
  const known = [...$('s-model').options].some((o) => o.value === settings.model);
  $('s-model').value = known ? settings.model : 'custom';
  if (!known) { settings.customModel ||= settings.model; $('s-customModel').value = settings.customModel; }
  $('custom-model-field').classList.toggle('hidden', $('s-model').value !== 'custom');
  $('preset').innerHTML = '<option value="">— выбрать шаблон роли —</option>' +
    PRESETS.map((p, i) => `<option value="${i}">${esc(p.name)}</option>`).join('');
  fillVoices();
  fillTtsModels();
  $('app-version').textContent = 'Версия ' + APP_VERSION;
}

function fillVoices() {
  const sel = $('voice-select');
  const voices = settings.voices || [];
  if (!voices.length) {
    sel.innerHTML = settings.voiceId
      ? `<option value="${esc(settings.voiceId)}">${esc(settings.voiceName || settings.voiceId)}</option>`
      : '<option value="">— загрузите голоса —</option>';
    return;
  }
  const label = (v) => {
    const l = v.labels || {};
    const extra = [l.gender, l.accent, l.age, l.language].filter(Boolean).join(', ');
    return v.name + (extra ? ` (${extra})` : '');
  };
  sel.innerHTML = voices.map((v) => `<option value="${esc(v.id)}">${esc(label(v))}</option>`).join('');
  if (settings.voiceId && !voices.some((v) => v.id === settings.voiceId)) {
    sel.insertAdjacentHTML('afterbegin', `<option value="${esc(settings.voiceId)}">${esc(settings.voiceName || settings.voiceId)}</option>`);
  }
  sel.value = settings.voiceId || '';
}

function fillTtsModels() {
  const sel = $('tts-model-select');
  const models = settings.ttsModels;
  if (models?.length) {
    sel.innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  }
  if (![...sel.options].some((o) => o.value === settings.ttsModel)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${esc(settings.ttsModel)}">${esc(settings.ttsModel)}</option>`);
  }
  sel.value = settings.ttsModel;
}

/** Загрузить голоса аккаунта и, если голос не выбран вручную, взять русский. → true, если получилось */
async function loadVoices({ quiet = false } = {}) {
  if (!settings.elevenKey) { toast('Сначала вставьте ключ ElevenLabs'); return false; }
  const btn = $('btn-load-voices');
  btn.disabled = true;
  btn.textContent = 'Загружаю…';
  try {
    const [voices, models] = await Promise.all([listVoices(settings.elevenKey), listModels(settings.elevenKey).catch(() => null)]);
    const patch = { voices };
    if (models?.length) patch.ttsModels = models;
    const cur = voices.find((x) => x.id === settings.voiceId);
    if (settings.voiceChosen && cur) {
      patch.voiceName = cur.name;
    } else {
      // Голос не выбран вручную или его нет в этом аккаунте (вставили ключ другого аккаунта):
      // русский свой (Voice Design/клон) → любой русский → свой → текущий → стандартный.
      // Голоса из библиотеки на бесплатном тарифе через API недоступны.
      const own = (x) => x.category === 'generated' || x.category === 'cloned';
      const v = voices.find((x) => x.ru === 2 && own(x))
        || voices.find((x) => x.ru === 2)
        || voices.find((x) => x.ru)
        || voices.find(own)
        || cur
        || voices.find((x) => x.category === 'premade')
        || voices[0];
      if (v) Object.assign(patch, { voiceId: v.id, voiceName: v.name, voiceChosen: false });
    }
    saveSettings(patch);
    fillVoices();
    fillTtsModels();
    if (!quiet) toast(`Голосов: ${voices.length} · выбран «${settings.voiceName}»`, 4000);
    return true;
  } catch (e) {
    toast(e.message, 4500);
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Загрузить голоса и модели';
  }
}

let previewAudio = null;
function previewVoice() {
  const v = (settings.voices || []).find((x) => x.id === $('voice-select').value);
  if (!v?.preview) { toast('Нет образца для этого голоса'); return; }
  if (previewAudio) { previewAudio.pause(); previewAudio = null; return; }
  player.pause();
  previewAudio = new Audio(v.preview);
  previewAudio.onended = () => { previewAudio = null; };
  previewAudio.play().catch(() => { previewAudio = null; toast('Не удалось проиграть образец'); });
}

async function refreshDataInfo() {
  const withoutAudio = tracks.filter((t) => t.audioStatus !== 'ready' && t.audioStatus !== 'pending').length;
  $('btn-tts-missing').textContent = `Озвучить треки без аудио (${withoutAudio})`;
  $('btn-tts-missing').disabled = !withoutAudio;
  let line = `Треков: ${tracks.length}`;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) line += ` · занято ${fmtSize(est.usage || 0)}`;
    const persisted = await navigator.storage?.persisted?.();
    if (persisted === false) line += ' · хранилище может очищаться системой';
  } catch { /* нет API */ }
  $('storage-info').textContent = line;
}

async function offerFile(blob, name, text) {
  const choice = await ask(`${text}\n${name} · ${fmtSize(blob.size)}`, [
    { label: 'Скачать', value: 'dl', primary: true },
    { label: 'Отмена', value: null },
  ]);
  if (choice !== 'dl') return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
  toast('Файл сохраняется в «Загрузки»');
}

async function withProgress(btn, fn) {
  const orig = btn.textContent;
  btn.disabled = true;
  try {
    return await fn((i, n) => { btn.textContent = `Обработка… ${i}/${n}`; });
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function exportBackup() {
  if (!tracks.length) { toast('Альманах пуст'); return; }
  try {
    const blob = await withProgress($('btn-export'), buildBackup);
    await offerFile(blob, `almanac-backup-${stamp()}.zip`, 'Резервная копия готова.');
  } catch (e) { toast('Ошибка: ' + e.message, 4500); }
}

async function exportMp3() {
  try {
    const { blob, count } = await withProgress($('btn-export-mp3'), buildMp3Zip);
    await offerFile(blob, `almanac-mp3-${stamp()}.zip`, `Треков в архиве: ${count}.`);
  } catch (e) { toast(e.message, 4500); }
}

async function importFile(file) {
  if (!file) return;
  try {
    const res = await withProgress($('btn-import'), (p) => importBackup(file, p));
    tracks = await db.getAllTracks();
    renderChat();
    renderAlmanac();
    refreshDataInfo();
    toast(`Добавлено треков: ${res.added}` + (res.skipped ? `, уже были: ${res.skipped}` : ''), 4000);
    if (res.settings && (await confirmAsk('В копии есть настройки (роль, модель, голос — без ключей). Восстановить их?', 'Восстановить'))) {
      const { chatId, ...rest } = res.settings;
      saveSettings(rest);
      fillSettings();
    }
    // В файле могут быть готовые вопросы-ответы без аудио — сразу предложим озвучить
    if (res.added && tracks.some((t) => t.audioStatus === 'none')) {
      if (settings.elevenKey) await ttsMissing();
      else toast('Чтобы озвучить: вставьте ключ ElevenLabs и нажмите «Озвучить треки без аудио»', 6000);
    }
  } catch (e) {
    toast('Не удалось восстановить: ' + e.message, 5000);
  }
}

let voiceAsking = false;
/** Озвучить всё, что без звука: в настройках — весь альманах, в альманахе — открытый список. */
async function ttsMissing(source = tracks) {
  if (voiceAsking) return;
  const list = source.filter(needsVoice);
  if (!list.length) { loadPackAudio(); return; }
  if (!settings.elevenKey) {
    showTab('settings');
    $('s-elevenKey').scrollIntoView({ block: 'center' });
    $('s-elevenKey').focus();
    toast('Вставьте ключ ElevenLabs, затем снова нажмите «Озвучить все»', 6000);
    return;
  }
  voiceAsking = true;
  try {
    // проверяем голос до траты символов: ключ мог смениться, а по умолчанию стоит английский
    if (!(await loadVoices({ quiet: true })) && !settings.voiceChosen) return;
    if (!settings.voiceId) return;
    const flash = /flash|turbo/.test(settings.ttsModel);
    const cost = Math.ceil(list.reduce((n, t) => n + ttsText(t).length, 0) * (flash ? 0.5 : 1));
    const left = await charsLeft(settings.elevenKey);
    const num = (n) => n.toLocaleString('ru-RU');
    let text = `Озвучить вопросов: ${list.length}? Нужно примерно ${num(cost)} символов ElevenLabs`;
    text += left === null ? '.' : `, осталось ${num(left)}.`;
    if (left !== null && left < cost) text += flash ? ' Хватит только на часть.' : ' Хватит только на часть. Модель Flash в Настройках тратит вдвое меньше.';
    if (!(await confirmAsk(text + ` Голос: ${settings.voiceName}. Не закрывайте приложение, пока идёт озвучка.`, 'Озвучить'))) return;
    list.filter((t) => byId(t.id) && needsVoice(t)).forEach((t) => enqueueTts(t.id));
  } finally {
    voiceAsking = false;
  }
}

/** Скачать готовую озвучку наборов с сайта. */
let packAudioBusy = false;
async function loadPackAudio() {
  if (packAudioBusy) return;
  const need = tracks.filter((t) => t.audioUrl && t.audioStatus !== 'ready' && t.audioStatus !== 'pending').length;
  if (!need) return;
  packAudioBusy = true;
  toast(`Скачиваю готовую озвучку: ${need}`, 4000);
  try {
    const { total, done } = await fetchPackAudio(tracks, setTrack);
    toast(done === total ? `Озвучка загружена: ${done}` : `Озвучка загружена: ${done} из ${total}. Остальное — при следующем запуске`, 4500);
    if (currentTab === 'almanac') renderAlmanac();
    refreshDataInfo();
  } finally {
    packAudioBusy = false;
  }
}

async function wipe() {
  if (!(await confirmAsk('Удалить ВСЕ треки, аудио и фото с телефона? Сделайте резервную копию, если они нужны.', 'Удалить всё', true))) return;
  if (!(await confirmAsk('Точно? Это нельзя отменить.', 'Да, удалить', true))) return;
  player.clear();
  await db.clearAll();
  tracks = [];
  imageUrls.forEach((urls) => urls.forEach((u) => URL.revokeObjectURL(u)));
  imageUrls.clear();
  saveSettings({ chatId: uid() });
  renderChat();
  refreshDataInfo();
  toast('Всё удалено');
}

// ---------------------------------------------------------------- привязка событий
function bind() {
  document.querySelectorAll('.tabbar button').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });

  // чат
  $('btn-send').onclick = send;
  $('btn-stop').onclick = () => streaming?.controller.abort();
  $('btn-new-chat').onclick = newChat;
  $('input').addEventListener('input', autosize);
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  $('input').addEventListener('focus', () => document.body.classList.add('keyboard'));
  $('input').addEventListener('blur', () => setTimeout(() => document.body.classList.remove('keyboard'), 100));
  $('btn-camera').onclick = () => $('file-camera').click();
  $('btn-gallery').onclick = () => $('file-gallery').click();
  for (const id of ['file-camera', 'file-gallery']) {
    $(id).onchange = async (e) => { await addFiles([...e.target.files]); e.target.value = ''; };
  }
  $('chat-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    const bubble = e.target.closest('.msg.bot');
    if (!btn || !bubble?.dataset.id) return;
    const id = bubble.dataset.id;
    const t = byId(id);
    if (!t) return;
    switch (btn.dataset.act) {
      case 'play': playFromChat(id); break;
      case 'toggle': player.toggle(); break;
      case 'tts': enqueueTts(id); break;
      case 'copy': copyText(t.answer); break;
      case 'star': toggleFav(id); break;
    }
  });

  // альманах
  $('search').addEventListener('input', renderAlmanac);
  $('btn-sort').onclick = () => { saveSettings({ sortNewest: !settings.sortNewest }); renderAlmanac(); };
  $('almanac-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-filter]');
    if (!b) return;
    saveSettings({ almanacFilter: b.dataset.filter });
    renderAlmanac();
    $('almanac-scroll').scrollTop = 0;
  });
  $('ts-fav').onclick = () => openTrackId && toggleFav(openTrackId);
  $('btn-voice-all').onclick = () => ttsMissing(listFor({ ...almanacView(), newest: false }));
  $('btn-voice-stop').onclick = stopTts;
  $('btn-play-all').onclick = () => {
    const first = almanacList().find((t) => t.audioStatus === 'ready');
    if (first) playFromAlmanac(first.id);
  };
  $('track-list').addEventListener('click', (e) => {
    const li = e.target.closest('.track');
    if (!li) return;
    const id = li.dataset.id;
    const t = byId(id);
    if (!t) return;
    if (e.target.closest('[data-act="more"]')) { openTrack(id); return; }
    if (e.target.closest('[data-act="star"]')) { toggleFav(id); return; }
    if (t.audioStatus === 'ready') {
      if (player.currentId === id) player.toggle();
      else playFromAlmanac(id);
    } else openTrack(id);
  });

  // шторки
  document.querySelectorAll('[data-close-sheet]').forEach((b) => { b.onclick = closeSheets; });
  $('ts-actions').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ts]');
    if (b) trackSheetAction(b.dataset.ts);
  });
  window.addEventListener('popstate', hideSheets); // системная кнопка «назад» закрывает шторку

  // плеер
  $('mini-title').onclick = () => { openSheet('player-sheet'); updatePlayerUI(); };
  $('mini-play').onclick = $('ps-play').onclick = () => player.toggle();
  $('mini-next').onclick = $('ps-next').onclick = () => player.next();
  $('mini-prev').onclick = $('ps-prev').onclick = () => player.prev();
  $('ps-back').onclick = () => player.skip(-10);
  $('ps-fwd').onclick = () => player.skip(10);
  $('ps-text').onclick = () => { if (player.track) { $('player-sheet').classList.add('hidden'); openTrack(player.track.id); } };
  const seek = $('ps-seek');
  seek.addEventListener('input', () => {
    seeking = true;
    const d = player.audio.duration;
    if (isFinite(d)) $('ps-cur').textContent = fmtTime((seek.value / 1000) * d);
  });
  seek.addEventListener('change', () => {
    const d = player.audio.duration;
    if (isFinite(d)) player.seek((seek.value / 1000) * d);
    seeking = false;
  });
  const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
  $('ps-rate').onclick = () => {
    const r = RATES[(RATES.indexOf(player.rate) + 1) % RATES.length];
    player.setRate(r);
    saveSettings({ rate: r });
    updatePlayerUI();
  };
  $('ps-autonext').onclick = () => {
    player.loop = !player.loop;
    saveSettings({ loop: player.loop });
    toast(player.loop ? 'По кругу: после последнего — снова первый' : 'Остановится после последнего', 2500);
    updatePlayerUI();
  };

  // настройки
  for (const k of BOUND) {
    const i = $('s-' + k);
    i.addEventListener(i.type === 'checkbox' || i.tagName === 'SELECT' ? 'change' : 'input', () => {
      saveSettings({ [k]: i.type === 'checkbox' ? i.checked : /Key$|^customModel$/.test(k) ? i.value.trim() : i.value });
    });
  }
  $('s-model').onchange = () => {
    const v = $('s-model').value;
    saveSettings({ model: v });
    $('custom-model-field').classList.toggle('hidden', v !== 'custom');
  };
  $('preset').onchange = async () => {
    const p = PRESETS[$('preset').value];
    $('preset').value = '';
    if (!p) return;
    if (settings.systemPrompt.trim() && settings.systemPrompt !== p.prompt &&
        !(await confirmAsk(`Заменить текущий промпт шаблоном «${p.name}»?`, 'Заменить'))) return;
    $('s-systemPrompt').value = p.prompt;
    saveSettings({ systemPrompt: p.prompt });
  };
  document.querySelectorAll('[data-toggle-secret]').forEach((b) => {
    b.onclick = (e) => {
      e.preventDefault();
      const i = $(b.dataset.toggleSecret);
      i.type = i.type === 'password' ? 'text' : 'password';
      b.textContent = i.type === 'password' ? 'Показать' : 'Скрыть';
    };
  });
  $('btn-load-voices').onclick = loadVoices;
  $('voice-select').onchange = () => {
    const id = $('voice-select').value;
    const v = (settings.voices || []).find((x) => x.id === id);
    saveSettings({ voiceId: id, voiceName: v?.name || settings.voiceName, voiceChosen: true });
  };
  $('btn-voice-preview').onclick = previewVoice;
  $('tts-model-select').onchange = () => saveSettings({ ttsModel: $('tts-model-select').value });
  $('btn-export').onclick = exportBackup;
  $('btn-export-mp3').onclick = exportMp3;
  $('btn-import').onclick = () => $('file-import').click();
  $('file-import').onchange = (e) => { importFile(e.target.files[0]); e.target.value = ''; };
  $('btn-tts-missing').onclick = () => ttsMissing();
  $('btn-wipe').onclick = wipe;

  // установка PWA
  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    $('btn-install').classList.remove('hidden');
  });
  $('btn-install').onclick = async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice;
    installEvent = null;
    $('btn-install').classList.add('hidden');
  };
}

// ---------------------------------------------------------------- старт
async function init() {
  if (!settings.chatId) saveSettings({ chatId: uid() });
  player.audio.hidden = true;
  document.body.append(player.audio);
  bind();
  fillSettings();
  try {
    tracks = await db.getAllTracks();
  } catch (e) {
    toast('Хранилище недоступно: ' + e.message, 6000);
  }
  // озвучка, прерванная закрытием приложения
  for (const t of tracks) {
    if (t.audioStatus === 'pending') {
      t.audioStatus = 'none';
      db.updateTrack(t.id, { audioStatus: 'none' });
    }
  }
  // просим браузер не очищать хранилище (установленному PWA Chrome обычно разрешает)
  if (tracks.length) navigator.storage?.persist?.().catch(() => {});
  player.autoNext = true; // всегда подряд
  player.loop = settings.loop !== false;
  player.setRate(settings.rate || 1);
  renderChat();
  if (settings.lastTab === 'almanac') showTab('almanac');
  updatePlayerUI();

  const saved = player.restoreState();
  if (saved?.id && byId(saved.id)) {
    const queue = (saved.queue || []).filter((id) => byId(id));
    await player.prepare(saved.id, queue.length ? queue : [saved.id], saved.time || 0, saved.source || null);
  }

  if (!settings.claudeKey && !settings.elevenKey && !tracks.length) {
    showTab('settings');
    toast('Вставьте API-ключи, чтобы начать', 4000);
  }

  // готовые наборы вопросов с сайта (data/packs.json) — добавляются сами
  syncPacks().then(async (res) => {
    if (!res.added && !res.updated && !res.removed) return;
    const hadOwn = tracks.some((t) => !t.pack); // свои вопросы из чата
    res.removedIds.forEach((id) => player.remove(id));
    tracks = await db.getAllTracks();
    if (!hadOwn) saveSettings({ sortNewest: false }); // набор — по порядку, с первого вопроса
    if (settings.almanacFilter === 'fav' && !tracks.some((t) => t.fav)) saveSettings({ almanacFilter: 'all' });
    if (res.packIds.length && trackGroups().length > 1) saveSettings({ almanacFilter: 'pack:' + res.packIds.at(-1) }); // сразу открыть новый набор
    renderChat();
    renderAlmanac();
    refreshDataInfo();
    if (!res.added) { if (res.removed) toast(`Удалено старых вопросов: ${res.removed}`, 4000); return; }
    showTab('almanac');
    toast((res.removed ? `Старые вопросы удалены (${res.removed}). ` : '') + `Добавлено вопросов: ${res.added} — ${res.titles.join(', ')}`, 5000);
    if (!settings.elevenKey && tracks.some((t) => t.audioStatus === 'none' && !t.audioUrl)) setTimeout(() => toast('Чтобы озвучить, вставьте ключ ElevenLabs в Настройках', 5000), 4600);
  }).catch(() => {}).then(loadPackAudio);

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();

// для отладки в консоли
window.__almanac = { player, settings, db, get tracks() { return tracks; } };
