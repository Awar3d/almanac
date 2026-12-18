// Плеер-плейлист: один <audio>, очередь id треков, Media Session API
// (кнопки наушников, экран блокировки, шторка уведомлений, работа при выключенном экране).

import { getAudio, getTrack } from './db.js';
import { trackTitle } from './md.js';

const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
const ICON = (s) => new URL(`icons/icon-${s}.png`, location.href).href;
const STATE_KEY = 'almanac.player.v1';

export class Player extends EventTarget {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.queue = [];
    this.index = -1;
    this.track = null;
    this.url = null;
    this.autoNext = true;
    this.loop = true; // после последнего — снова первый (и один трек повторяется)
    this.source = null; // откуда очередь: на новом круге берём свежий список
    this.resolveQueue = null; // (source) => [id]
    this.rate = 1;
    this.describe = (t) => ({ title: trackTitle(t), album: 'Альманах' });
    this._loadToken = 0;
    this._lastSave = 0;
    this._bindAudio();
    this._bindMediaSession();
  }

  get currentId() { return this.track?.id || null; }
  get playing() { return !!this.track && !this.audio.paused; }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  setRate(r) {
    this.rate = r;
    this.audio.defaultPlaybackRate = r;
    this.audio.playbackRate = r;
    this._position();
  }

  /** Загрузить трек по индексу очереди. false — у трека нет аудио. */
  async _load(index, { autoplay = true, time = 0 } = {}) {
    const id = this.queue[index];
    if (!id) return false;
    const token = ++this._loadToken;
    const [track, blob] = await Promise.all([getTrack(id), getAudio(id)]);
    if (token !== this._loadToken) return true; // пока грузили, выбрали другой трек
    if (!track || !blob) return false;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.track = track;
    this.index = index;
    this.audio.src = this.url;
    this.audio.defaultPlaybackRate = this.rate;
    this.audio.playbackRate = this.rate;
    if (time) {
      this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = Math.min(time, this.audio.duration || time); }, { once: true });
    }
    this._metadata();
    this.emit('change');
    this._save(true);
    if (autoplay) {
      try { await this.audio.play(); } catch (e) { this.emit('error', e); }
    }
    return true;
  }

  /** Играть трек id; queue — порядок плейлиста (массив id), source — откуда он взят. */
  async play(id, queue, source = null) {
    if (queue) { this.queue = queue.slice(); this.source = source; }
    let i = this.queue.indexOf(id);
    if (i < 0) { this.queue = [id]; i = 0; }
    if (this.currentId === id && this.audio.src) {
      this.index = i;
      if (this.audio.paused) await this.audio.play().catch((e) => this.emit('error', e));
      this.emit('change');
      return true;
    }
    return this._load(i);
  }

  /** Подготовить трек без воспроизведения (восстановление после перезапуска). */
  async prepare(id, queue, time = 0, source = null) {
    this.queue = queue.slice();
    this.source = source;
    const i = this.queue.indexOf(id);
    if (i < 0) return false;
    return this._load(i, { autoplay: false, time });
  }

  async next(auto = false) {
    for (let i = this.index + 1; i < this.queue.length; i++) {
      if (await this._load(i)) return true;
    }
    if (this.loop) {
      // новый круг — со свежим списком (например, в избранное добавили вопрос)
      const fresh = this.source && this.resolveQueue ? this.resolveQueue(this.source) : null;
      if (fresh?.length) this.queue = fresh.slice();
      for (let i = 0; i < this.queue.length; i++) {
        if (await this._load(i)) return true; // в т. ч. тот же трек, если он один
      }
    }
    if (auto) this.emit('end');
    return false;
  }

  async prev() {
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      return;
    }
    for (let i = this.index - 1; i >= 0; i--) {
      if (await this._load(i)) return;
    }
    if (this.loop) {
      for (let i = this.queue.length - 1; i > this.index; i--) {
        if (await this._load(i)) return;
      }
    }
    this.audio.currentTime = 0;
  }

  toggle() {
    if (!this.track) return;
    if (this.audio.paused) this.audio.play().catch((e) => this.emit('error', e));
    else this.audio.pause();
  }

  pause() { this.audio.pause(); }

  seek(t) {
    if (!isFinite(this.audio.duration)) return;
    this.audio.currentTime = Math.max(0, Math.min(t, this.audio.duration));
    this._position();
  }

  skip(d) { this.seek(this.audio.currentTime + d); }

  /** Убрать трек из очереди (удалён). */
  remove(id) {
    const i = this.queue.indexOf(id);
    if (i >= 0) {
      this.queue.splice(i, 1);
      if (i < this.index) this.index--;
    }
    if (this.currentId === id) this.clear();
  }

  clear() {
    this._loadToken++;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.track = null;
    this.index = -1;
    if (ms) { ms.metadata = null; ms.playbackState = 'none'; }
    localStorage.removeItem(STATE_KEY);
    this.emit('change');
  }

  /** Обновить данные текущего трека (например, после переозвучки). */
  async refresh(id) {
    if (this.currentId !== id) return;
    const wasPlaying = this.playing;
    const time = this.audio.currentTime;
    await this._load(this.index, { autoplay: wasPlaying, time });
  }

  restoreState() {
    try { return JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); } catch { return null; }
  }

  _save(force) {
    const now = Date.now();
    if (!force && now - this._lastSave < 4000) return;
    this._lastSave = now;
    if (!this.track) return;
    localStorage.setItem(STATE_KEY, JSON.stringify({ id: this.track.id, queue: this.queue, source: this.source, time: this.audio.currentTime || 0 }));
  }

  _bindAudio() {
    const a = this.audio;
    a.addEventListener('play', () => { if (ms) ms.playbackState = 'playing'; this.emit('state'); });
    a.addEventListener('pause', () => { if (ms) ms.playbackState = 'paused'; this._save(true); this.emit('state'); });
    a.addEventListener('timeupdate', () => { this.emit('time'); this._save(false); });
    a.addEventListener('loadedmetadata', () => { this._position(); this.emit('time'); });
    a.addEventListener('ratechange', () => this._position());
    a.addEventListener('ended', () => {
      if (this.autoNext) this.next(true);
      else { this.emit('end'); this.emit('state'); }
    });
    a.addEventListener('error', () => { if (this.track) this.emit('error', a.error); });
  }

  _bindMediaSession() {
    if (!ms) return;
    const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* не поддерживается */ } };
    set('play', () => this.audio.play());
    set('pause', () => this.audio.pause());
    set('stop', () => { this.audio.pause(); this.seek(0); });
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekbackward', (d) => this.skip(-(d.seekOffset || 10)));
    set('seekforward', (d) => this.skip(d.seekOffset || 10));
    set('seekto', (d) => this.seek(d.seekTime));
  }

  _metadata() {
    if (!ms || !this.track || typeof MediaMetadata === 'undefined') return;
    const d = this.describe(this.track);
    ms.metadata = new MediaMetadata({
      title: d.title,
      artist: d.artist || 'Claude',
      album: d.album || 'Альманах',
      artwork: [
        { src: ICON(192), sizes: '192x192', type: 'image/png' },
        { src: ICON(512), sizes: '512x512', type: 'image/png' },
      ],
    });
  }

  _position() {
    if (!ms?.setPositionState) return;
    const d = this.audio.duration;
    if (!isFinite(d) || d <= 0) return;
    try {
      ms.setPositionState({ duration: d, playbackRate: this.audio.playbackRate || 1, position: Math.min(this.audio.currentTime, d) });
    } catch { /* игнор */ }
  }
}
