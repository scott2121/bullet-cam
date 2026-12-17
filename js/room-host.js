// The room, run by the host's browser: participants, left-to-right order, the shooting
// schedule, collecting photos, alignment and the finished video.
// Guests talk to it over the network (net.js); the host's own UI talks to it directly.
// Nothing is uploaded anywhere: photos and videos live in this page's memory only.
//
// Guests are untrusted (anyone with the link): every message is validated, and what a
// single guest can make the host do (participants, decoding, sending) is bounded.

import { HostNet, randomId } from './net.js';
import { playbackSequence } from './preview.js';
import { encodeVideo } from './encoder.js';
import { alignInWorker, warmUpAligner } from './align-client.js';
import { b64url, checkJoinProof, hostAuthText, hostPeerId, sign } from './auth.js';

export const OUT_W = 1080;
export const OUT_H = 1920;
const PREVIEW_W = 540;
const MAX_PARTICIPANTS = 12;
const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
const MAX_PHOTO_SIDE = 4096;
const MAX_PHOTO_PIXELS = 4096 * 3072;
const MIN_PHOTO_SIDE = 64;
const UPLOAD_GRACE_MS = 20_000;
const MAX_CONNS_PER_PARTICIPANT = 2;
const JOIN_WINDOW_MS = 10_000;
const MAX_JOINS_PER_WINDOW = 12; // a whole group scanning the QR code at once is fine
const IDENT_TIMEOUT_MS = 10_000; // between the host's proof and the guest's identity
const MAX_VIDEO_SENDS = 6; // per guest and video, however often it reconnects and asks
const STATE_MIN_INTERVAL_MS = 150;
const MODES = ['slide', 'boomerang', 'reverse', 'loop'];
const LOCAL = Symbol('host-ui'); // the host's own page, as a "connection"

/** Host clock: what every phone synchronises to. */
export const hostNow = () => performance.now();

const clamp = (n, min, max, fallback) => {
  const v = typeof n === 'number' ? n : Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
};
const isStr = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

function cleanName(raw, fallback) {
  const s = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) : '';
  return s || fallback;
}

function cleanAdjust(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return { dx: clamp(raw.dx, -0.5, 0.5, 0), dy: clamp(raw.dy, -0.5, 0.5, 0), s: clamp(raw.s, 0.5, 2, 1), r: clamp(raw.r, -45, 45, 0) };
}

/** Width/height from a JPEG frame header, or null when it is not a baseline/progressive JPEG. */
export function jpegSize(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const u16 = (i) => (b[i] << 8) | b[i + 1];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = u16(i + 2);
    if (len < 2 || i + 2 + len > b.length) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      // Only what browsers decode: baseline, extended and progressive Huffman.
      if (m !== 0xc0 && m !== 0xc1 && m !== 0xc2) return null;
      if (len < 7) return null;
      const h = u16(i + 5);
      const w = u16(i + 7);
      return w > 0 && h > 0 ? { w, h } : null;
    }
    if (m === 0xd9 || m === 0xda) return null;
    i += 2 + len;
  }
  return null;
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement('canvas'), { width: w, height: h });
}
function context2d(canvas, opts) {
  const ctx = canvas.getContext('2d', opts);
  if (!ctx) throw new Error('メモリが足りないため画像を処理できません。写真の枚数を減らすか、ページを開き直してください');
  return ctx;
}
/** Frees a canvas's pixels now instead of at the next garbage collection (matters on iOS). */
function release(canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

/** Decodes a photo and center-crops it to the output size, as RGBA. */
async function normalizePhoto(blob, W, H) {
  const bmp = await createImageBitmap(blob);
  const canvas = makeCanvas(W, H);
  try {
    const s = Math.max(W / bmp.width, H / bmp.height);
    const sw = W / s;
    const sh = H / s;
    const ctx = context2d(canvas, { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, W, H);
    return { data: ctx.getImageData(0, 0, W, H).data, width: W, height: H };
  } finally {
    bmp.close();
    release(canvas);
  }
}

function downscale(frame, w) {
  const h = Math.round((w * frame.height) / frame.width);
  const src = makeCanvas(frame.width, frame.height);
  const dst = makeCanvas(w, h);
  try {
    context2d(src).putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
    const ctx = context2d(dst);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, w, h);
    return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
  } finally {
    release(src);
    release(dst);
  }
}

async function rgbaToUrl(frame) {
  const c = makeCanvas(frame.width, frame.height);
  try {
    context2d(c).putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
    const blob = c.convertToBlob
      ? await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
      : await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    return URL.createObjectURL(blob);
  } finally {
    release(c);
  }
}

export class HostRoom {
  /**
   * record: { secret, tag, keyPair, pubRaw, hostPid?, participants?, order?, locked? } (from host-store.js)
   * onLocal(msg): delivers messages to the host's own UI. persist(record): saves the room.
   */
  static async create(opts) {
    const peerId = await hostPeerId(opts.record.secret);
    return new HostRoom({ ...opts, peerId });
  }

  constructor({ record, peerId, hostName, hostShoots, local, onLocal, onNetStatus, persist }) {
    this.record = record;
    this.secret = record.secret;
    this.local = local;
    this.onLocal = onLocal;
    this.persist = persist;
    this.participants = new Map(); // pid -> participant
    this.order = [];
    this.shots = []; // only the latest shot is kept (older ones are freed once their job ends)
    this.conns = new Map(); // network cid -> { pid } (identified guests)
    this.authing = new Set(); // cids whose hello is being checked
    this.proven = new Map(); // cid -> timer: proof sent, waiting for the guest's identity
    this.joins = []; // times of recent new participants
    this.locked = !!record.locked;
    this.alignAvailable = true;
    this.stateQueued = false;
    this.destroyed = false;
    this.decodeQueue = Promise.resolve();
    this.videoQueue = [];
    this.videoSending = false;
    this.pubB64 = b64url(record.pubRaw);

    if (record.participants?.length) {
      for (const p of record.participants) this.participants.set(p.pid, { ...p, conns: new Set(), ready: false, camera: null });
      this.order = (record.order ?? []).filter((pid) => this.participants.has(pid));
      for (const pid of this.participants.keys()) if (!this.order.includes(pid)) this.order.push(pid);
      this.hostPid = record.hostPid;
    }
    if (!this.participants.has(this.hostPid)) {
      const host = this.addParticipant(hostName, true, hostShoots);
      this.hostPid = host.pid;
    }
    this.participants.get(this.hostPid).conns.add(LOCAL);
    this.save();

    this.net = new HostNet({ peerId, channelName: `bulletcam-local-${peerId}`, local });
    this.net.on('status', (state, detail) => onNetStatus?.(state, detail));
    this.net.on('data', (cid, msg) => this.onNetMessage(cid, msg));
    this.net.on('close', (cid) => this.onNetClose(cid));
    this.net.start().catch((err) => onNetStatus?.('error', err.message));
    warmUpAligner();
  }

  get caps() {
    return { align: this.alignAvailable, video: typeof VideoEncoder !== 'undefined' || typeof MediaRecorder !== 'undefined' };
  }

  get joinUrl() {
    const base = location.origin + location.pathname.replace(/[^/]*$/, '');
    const extra = this.local ? '?net=local' : '';
    return `${base}${extra}#r=${this.secret}&k=${this.record.tag}`;
  }

  save() {
    this.persist?.({
      ...this.record,
      hostPid: this.hostPid,
      order: this.order,
      locked: this.locked,
      participants: [...this.participants.values()].map(({ pid, token, name, isHost, shooter }) => ({ pid, token, name, isHost, shooter })),
    });
  }

  addParticipant(name, isHost, shooter = true) {
    if (this.participants.size >= MAX_PARTICIPANTS) throw new Error(`このルームは満員です（最大${MAX_PARTICIPANTS}人）`);
    const pid = randomId(10);
    const p = {
      pid,
      token: randomId(24),
      name: cleanName(name, isHost ? 'ホスト' : `カメラ${this.participants.size + 1}`),
      isHost,
      shooter,
      conns: new Set(),
      ready: false,
      camera: null,
    };
    this.participants.set(pid, p);
    this.order.push(pid);
    this.save();
    this.queueState();
    return p;
  }

  // ---------- transport ----------

  sendTo(p, msg) {
    for (const c of p.conns) {
      if (c === LOCAL) queueMicrotask(() => this.onLocal(msg));
      else this.net.send(c, msg);
    }
  }

  broadcast(msg) {
    for (const p of this.participants.values()) this.sendTo(p, msg);
  }

  onNetMessage(cid, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') return;
    const info = this.conns.get(cid);
    if (!info) {
      if (msg.t === 'hello') this.onHello(cid, msg).catch((err) => console.warn('hello failed', err));
      else if (msg.t === 'ident' && this.proven.has(cid)) this.onIdent(cid, msg);
      return; // nothing else counts before a guest has identified itself
    }
    if (msg.t === 'hello' || msg.t === 'ident') return; // already identified on this connection
    const p = this.participants.get(info.pid);
    if (!p) return;
    this.handleMessage(p, msg, (m) => this.net.send(cid, m), cid);
  }

  async onHello(cid, msg) {
    if (this.authing.has(cid) || this.proven.has(cid) || this.conns.has(cid)) return;
    if (!isStr(msg.nonce, 64) || !isStr(msg.proof, 128)) return this.net.close(cid);
    const remote = this.net.remoteId(cid);
    this.authing.add(cid);
    let sig;
    try {
      // The guest proves it has the invite link; the host proves it is the real host.
      if (!remote || !(await checkJoinProof(this.secret, remote, msg.nonce, msg.proof))) return this.net.close(cid);
      sig = await sign(this.record.keyPair.privateKey, hostAuthText(this.secret, msg.nonce, remote));
    } finally {
      this.authing.delete(cid);
    }
    if (this.destroyed || this.net.remoteId(cid) !== remote) return; // closed meanwhile
    this.net.markAuthed(cid);
    this.net.send(cid, { t: 'auth', pub: this.pubB64, sig });
    // The guest checks the proof, and only then says who it is (so a fake host never learns its token).
    this.proven.set(
      cid,
      setTimeout(() => this.proven.has(cid) && this.net.close(cid), IDENT_TIMEOUT_MS),
    );
  }

  onIdent(cid, msg) {
    clearTimeout(this.proven.get(cid));
    this.proven.delete(cid);
    let p = isStr(msg.pid, 32) ? this.participants.get(msg.pid) : null;
    if (p && (p.isHost || p.token !== msg.token)) p = null;
    if (!p && msg.pid !== undefined && msg.pid !== null) {
      // Stale identity (removed, or the room was recreated): ask it to join again.
      this.net.send(cid, { t: 'removed' });
      setTimeout(() => this.net.close(cid), 500);
      return;
    }
    if (!p) {
      const refuse = (message) => {
        this.net.send(cid, { t: 'full', message });
        setTimeout(() => this.net.close(cid), 500);
      };
      if (this.locked) return refuse('ホストが参加の受付を締め切りました');
      const now = performance.now();
      this.joins = this.joins.filter((t) => now - t < JOIN_WINDOW_MS);
      if (this.joins.length >= MAX_JOINS_PER_WINDOW) {
        // Not final: the guest tries again by itself a little later.
        this.net.send(cid, { t: 'busy' });
        setTimeout(() => this.net.close(cid), 500);
        return;
      }
      try {
        p = this.addParticipant(msg.name, false, true);
      } catch (err) {
        return refuse(err.message);
      }
      this.joins.push(now);
    }
    this.conns.set(cid, { pid: p.pid });
    p.conns.add(cid);
    while (p.conns.size > MAX_CONNS_PER_PARTICIPANT) {
      const oldest = p.conns.values().next().value;
      this.net.close(oldest); // fires onNetClose
      p.conns.delete(oldest);
      this.conns.delete(oldest);
    }
    this.net.send(cid, { t: 'welcome', pid: p.pid, token: p.token });
    this.attach(p, cid);
  }

  /** Catch a (re)connected guest up: state, a shot it is part of, the finished video. */
  attach(p, cid) {
    const send = (m) => this.net.send(cid, m);
    send(this.stateFor(p));
    const shot = this.latestShot();
    if (shot && shot.status === 'capturing' && shot.expected.includes(p.pid) && !shot.frames.has(p.pid) && hostNow() < shot.at) {
      send({ t: 'shoot', shotId: shot.shotId, at: shot.at, expected: shot.expected });
    }
    // The finished video is not pushed here: the guest asks for it ('getVideo') if it lacks it.
    this.queueState();
  }

  onNetClose(cid) {
    this.authing.delete(cid);
    clearTimeout(this.proven.get(cid));
    this.proven.delete(cid);
    const info = this.conns.get(cid);
    this.conns.delete(cid);
    const p = info && this.participants.get(info.pid);
    if (p) {
      p.conns.delete(cid);
      if (p.conns.size === 0) p.ready = false;
      this.queueState();
    }
  }

  /** The host's own UI sends through here. */
  fromHostUi(msg) {
    const p = this.participants.get(this.hostPid);
    this.handleMessage(p, msg, (m) => queueMicrotask(() => this.onLocal(m)), LOCAL);
  }

  // ---------- state ----------

  latestShot() {
    return this.shots[this.shots.length - 1] ?? null;
  }

  findShot(shotId) {
    const shot = this.shots.find((s) => s.shotId === shotId);
    if (!shot) throw new Error('撮影データが見つかりません');
    return shot;
  }

  shooters() {
    return this.order.map((pid) => this.participants.get(pid)).filter((p) => p && p.shooter);
  }

  queueState() {
    if (this.stateQueued || this.destroyed) return;
    this.stateQueued = true;
    // At most a few broadcasts a second, however chatty the guests are.
    const wait = Math.max(0, (this.lastStateAt ?? -1e9) + STATE_MIN_INTERVAL_MS - performance.now());
    setTimeout(() => {
      this.stateQueued = false;
      if (this.destroyed) return;
      this.lastStateAt = performance.now();
      for (const p of this.participants.values()) if (p.conns.size) this.sendTo(p, this.stateFor(p));
    }, 0);
  }

  stateFor(viewer) {
    const shooters = this.shooters().map((p) => p.pid);
    const shot = this.latestShot();
    return {
      t: 'state',
      roomId: this.secret.slice(0, 6),
      joinUrl: viewer.isHost ? this.joinUrl : null,
      caps: this.caps,
      locked: this.locked,
      you: { pid: viewer.pid, isHost: viewer.isHost },
      participants: this.order.map((pid) => {
        const p = this.participants.get(pid);
        const slot = shooters.indexOf(pid);
        return {
          pid,
          name: p.name,
          isHost: p.isHost,
          shooter: p.shooter,
          connected: p.conns.size > 0,
          ready: p.ready,
          landscape: !!(p.camera && p.camera.w > p.camera.h),
          slot: slot >= 0 ? slot + 1 : null,
        };
      }),
      shooterCount: shooters.length,
      shot: shot ? this.shotSummary(shot, viewer) : null,
    };
  }

  shotSummary(shot, viewer) {
    const pr = shot.prepared;
    return {
      shotId: shot.shotId,
      at: shot.at,
      status: shot.status,
      error: shot.error,
      warning: viewer.isHost ? shot.warning : null,
      progress: shot.progress,
      expected: shot.expected,
      received: shot.expected
        .concat([...shot.frames.keys()].filter((pid) => !shot.expected.includes(pid)))
        .map((pid) => ({ pid, ok: shot.frames.has(pid), skipped: shot.skipped.has(pid), errMs: shot.frames.get(pid)?.errMs ?? null })),
      prepared: pr && {
        gen: pr.gen,
        order: pr.order,
        align: pr.align,
        zoom: pr.zoom,
        report: pr.report,
        // Preview images exist only in the host's page.
        previews: viewer.isHost ? pr.previewUrls : null,
      },
      video: shot.video && { gen: shot.video.gen, url: viewer.isHost ? shot.video.url : null, mime: shot.video.mime, params: shot.video.params },
    };
  }

  // ---------- messages ----------

  handleMessage(p, msg, reply, cid) {
    switch (msg.t) {
      case 'ping':
        if (!Number.isFinite(msg.id) || !Number.isFinite(msg.c)) return;
        // k lets guests notice when this clock jumps (e.g. the host phone slept).
        reply({ t: 'pong', id: msg.id, c: msg.c, s: hostNow(), k: Date.now() - performance.now() });
        return;
      case 'status': {
        const ready = msg.ready === true;
        const camera =
          msg.camera && Number.isFinite(msg.camera.w) && Number.isFinite(msg.camera.h)
            ? { w: clamp(msg.camera.w, 0, 10000, 0), h: clamp(msg.camera.h, 0, 10000, 0) }
            : null;
        const changed = ready !== p.ready || camera?.w !== p.camera?.w || camera?.h !== p.camera?.h;
        p.ready = ready;
        p.camera = camera;
        if (changed) this.queueState();
        return;
      }
      case 'frame':
        this.acceptFrame(p, msg).then(
          () => reply({ t: 'frameAck', shotId: msg.shotId, ok: true }),
          (err) => reply({ t: 'frameAck', shotId: msg.shotId, ok: false, error: err.message }),
        );
        return;
      case 'getVideo': {
        // A guest that (re)connected after the video was made asks for it.
        const shot = this.latestShot();
        if (p.isHost || !shot?.video || msg.shotId !== shot.shotId || msg.gen !== shot.video.gen) return;
        if (cid !== LOCAL) this.queueVideo(shot, cid);
        return;
      }
      case 'skip': {
        // This phone could not take its photo: do not wait for it.
        const shot = this.shots.find((s) => s.shotId === msg.shotId);
        if (shot && shot.status === 'capturing' && shot.expected.includes(p.pid) && !shot.frames.has(p.pid)) {
          shot.skipped.add(p.pid);
          this.checkComplete(shot);
          this.queueState();
        }
        return;
      }
    }
    if (!p.isHost) {
      reply({ t: 'error', message: 'ホストだけが操作できます' });
      return;
    }
    try {
      switch (msg.t) {
        case 'arm':
          return this.arm(msg.delayMs);
        case 'order':
          return this.setOrder(msg.order);
        case 'shooter': {
          const target = this.participants.get(msg.pid);
          if (target) target.shooter = !!msg.shooter;
          this.save();
          return this.queueState();
        }
        case 'lock':
          this.locked = !!msg.locked;
          this.save();
          return this.queueState();
        case 'remove':
          return this.removeParticipant(msg.pid);
        case 'prepare': {
          const shot = this.findShot(msg.shotId);
          const req = ++shot.prepReq;
          const order = msg.order;
          const align = msg.align !== false;
          // Only the newest request runs: earlier ones still waiting are skipped.
          return this.enqueue(shot, () => (req === shot.prepReq ? this.prepare(shot, order, align) : undefined));
        }
        case 'render': {
          const shot = this.findShot(msg.shotId);
          const params = this.renderParams(shot, msg);
          return this.enqueue(shot, () => this.render(shot, params));
        }
        case 'end':
          return this.destroy();
        default:
          reply({ t: 'error', message: '不明な操作です' });
      }
    } catch (err) {
      reply({ t: 'error', message: err.message });
    }
  }

  removeParticipant(pid) {
    const target = this.participants.get(pid);
    if (!target || target.isHost) return;
    for (const c of [...target.conns]) {
      this.net.send(c, { t: 'removed' });
      setTimeout(() => this.net.close(c), 300);
      this.conns.delete(c);
    }
    this.participants.delete(pid);
    this.order = this.order.filter((x) => x !== pid);
    const shot = this.latestShot();
    if (shot?.status === 'capturing') {
      shot.expected = shot.expected.filter((x) => x !== pid);
      shot.frames.delete(pid);
      this.checkComplete(shot);
    }
    this.save();
    this.queueState();
  }

  setOrder(order) {
    if (!Array.isArray(order)) return;
    const known = [...new Set(order.filter((pid) => typeof pid === 'string' && this.participants.has(pid)))];
    this.order = known.concat(this.order.filter((pid) => !known.includes(pid)));
    this.save();
    this.queueState();
  }

  // ---------- shooting ----------

  arm(delayMsRaw) {
    const current = this.latestShot();
    if (current && current.status === 'capturing') throw new Error('撮影中です。完了までお待ちください');
    const shooters = this.shooters().filter((p) => p.conns.size > 0 && p.ready);
    if (shooters.length === 0) throw new Error('カメラを起動している参加者がいません');
    const delayMs = clamp(delayMsRaw, 1500, 10000, 3000);
    const shot = {
      shotId: randomId(10),
      at: hostNow() + delayMs,
      expected: shooters.map((p) => p.pid),
      frames: new Map(), // pid -> { blob, errMs }
      skipped: new Set(),
      status: 'capturing',
      error: null,
      warning: null,
      progress: null,
      prepReq: 0,
      prepGen: 0,
      prepared: null,
      renderGen: 0,
      video: null,
      queue: Promise.resolve(),
    };
    shot.finalizeTimer = setTimeout(() => this.finalize(shot), delayMs + UPLOAD_GRACE_MS);
    // Older shots are no longer shown anywhere: free their photos and images.
    for (const old of this.shots) this.dispose(old);
    this.shots = [shot];
    this.videoQueue = [];
    // A connection still busy with a video would get the shutter signal too late: cut it, so
    // the phone reconnects at once and is sent the signal again (attach) before the moment.
    for (const p of this.participants.values()) {
      for (const cid of p.conns) if (cid !== LOCAL && this.net.backlog(cid) > 256 * 1024) this.net.close(cid);
    }
    this.broadcast({ t: 'shoot', shotId: shot.shotId, at: shot.at, expected: shot.expected });
    this.queueState();
  }

  async acceptFrame(p, msg) {
    const shot = this.findShot(msg.shotId);
    if (!shot.expected.includes(p.pid)) throw new Error('この撮影の参加者ではありません');
    if (shot.frames.has(p.pid)) return; // a retry of a photo we already have
    if (shot.status !== 'capturing') throw new Error('受付時間を過ぎました');
    const bytes = msg.jpeg instanceof ArrayBuffer ? msg.jpeg : msg.jpeg instanceof Uint8Array ? msg.jpeg.slice().buffer : null;
    if (!bytes) throw new Error('写真のデータが壊れています');
    if (bytes.byteLength > MAX_PHOTO_BYTES) throw new Error('写真が大きすぎます');
    const size = jpegSize(bytes);
    if (!size) throw new Error('JPEG画像として読み込めません');
    if (Math.max(size.w, size.h) > MAX_PHOTO_SIDE || Math.min(size.w, size.h) < MIN_PHOTO_SIDE || size.w * size.h > MAX_PHOTO_PIXELS) {
      throw new Error(`画像サイズが対応範囲外です（${size.w}×${size.h}）`);
    }
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    // Make sure it really decodes, one photo at a time (decoding is the memory-hungry part).
    const decodes = (this.decodeQueue = this.decodeQueue.then(async () => {
      const bmp = await createImageBitmap(blob).catch(() => null);
      if (!bmp) return false;
      bmp.close();
      return true;
    }));
    if (!(await decodes)) throw new Error('JPEG画像として読み込めません');
    if (shot.status !== 'capturing' || !this.shots.includes(shot)) throw new Error('受付時間を過ぎました');
    if (!this.participants.has(p.pid) || !shot.expected.includes(p.pid)) throw new Error('この撮影の参加者ではありません');
    const errMs = msg.errMs === null || msg.errMs === undefined ? null : Math.round(clamp(msg.errMs, -10000, 10000, 0));
    shot.frames.set(p.pid, { blob, errMs });
    shot.skipped.delete(p.pid);
    this.queueState();
    this.checkComplete(shot);
  }

  checkComplete(shot) {
    if (shot.status !== 'capturing') return;
    // Everyone sent a photo or said they could not: no need to wait for the timer.
    if (shot.expected.every((pid) => shot.frames.has(pid) || shot.skipped.has(pid))) this.finalize(shot);
  }

  finalize(shot) {
    if (shot.status !== 'capturing' || this.destroyed) return;
    clearTimeout(shot.finalizeTimer);
    if (shot.frames.size === 0) {
      shot.status = 'error';
      shot.error = '写真が1枚も届きませんでした';
      this.queueState();
      return;
    }
    shot.status = 'processing';
    this.queueState();
    this.enqueue(shot, () => this.prepare(shot, this.order, this.alignAvailable));
    this.pumpVideos();
  }

  enqueue(shot, job) {
    if (shot.status === 'capturing') throw new Error('まだ撮影中です');
    shot.queue = shot.queue.then(job).catch((err) => {
      console.error(err);
      if (shot.disposed) return;
      shot.status = 'error';
      shot.error = err.message ?? String(err);
      shot.progress = null;
      this.queueState();
    });
  }

  frameOrder(shot, order) {
    const want = Array.isArray(order) ? order.filter((pid) => typeof pid === 'string') : [];
    const base = [...new Set(want.filter((pid) => shot.frames.has(pid)))];
    const fromRoom = this.order.filter((pid) => shot.frames.has(pid) && !base.includes(pid));
    const rest = [...shot.frames.keys()].filter((pid) => !base.includes(pid) && !fromRoom.includes(pid));
    return base.concat(fromRoom, rest);
  }

  /**
   * Decodes the photos one by one. Every stored photo decoded once on arrival, so a failure
   * here is the phone running short of memory: leave that photo out of this video only.
   */
  async decodeFrames(shot, pids) {
    const frames = [];
    const kept = [];
    const dropped = [];
    for (const pid of pids) {
      try {
        frames.push(await normalizePhoto(shot.frames.get(pid).blob, OUT_W, OUT_H));
        kept.push(pid);
      } catch (err) {
        if (/メモリ/.test(err.message)) throw err;
        console.warn('could not decode a photo this time', err);
        dropped.push(pid);
      }
    }
    if (dropped.length) {
      const names = dropped.map((pid) => this.participants.get(pid)?.name ?? '退出した参加者').join('、');
      shot.warning = `${names} の写真を読み込めなかったため、今回は除いています（他のアプリを閉じてから作り直すと入ることがあります）`;
    }
    if (!frames.length) throw new Error('写真を読み込めませんでした。他のアプリを閉じてから、もう一度お試しください');
    return { frames, pids: kept };
  }

  async prepare(shot, order, align) {
    if (this.destroyed || !this.shots.includes(shot) || shot.disposed) return;
    shot.status = 'processing';
    shot.error = null;
    shot.warning = null;
    shot.progress = null;
    this.queueState();

    let { frames, pids } = await this.decodeFrames(shot, this.frameOrder(shot, order));
    let result = null;
    let usedAlign = align && this.alignAvailable && !shot.alignFailed && frames.length > 1;
    if (usedAlign) {
      try {
        result = await alignInWorker(frames, { align: true, adjust: null, full: true, previewWidth: PREVIEW_W });
      } catch (err) {
        console.warn('alignment failed for this shot', err);
        usedAlign = false;
        shot.alignFailed = true; // do not try again for this shot on every render
        shot.warning = '自動の位置補正ができなかったため、補正なしで表示しています';
        // Turn the option off only if OpenCV cannot be loaded at all (checked again in the background).
        warmUpAligner().then((ok) => {
          if (!ok && this.alignAvailable) {
            this.alignAvailable = false;
            this.queueState();
          }
        });
        // The input buffers were handed to the worker: decode again.
        ({ frames, pids } = await this.decodeFrames(shot, pids));
      }
    }
    if (!result) {
      result = {
        zoom: 1,
        report: frames.map(() => ({ ok: true, skipped: true })),
        full: frames,
        preview: frames.map((f) => downscale(f, PREVIEW_W)),
      };
    }
    if (this.destroyed || !this.shots.includes(shot) || shot.disposed) return;
    const previewUrls = [];
    for (const f of result.preview) previewUrls.push(await rgbaToUrl(f));
    // Free the previous images before making the new full-size ones.
    this.disposePrepared(shot.prepared);
    shot.prepared = null;
    const bitmaps = [];
    for (let i = 0; i < result.full.length; i++) {
      const f = result.full[i];
      bitmaps.push(await createImageBitmap(new ImageData(f.data, f.width, f.height)));
      result.full[i] = null;
    }
    const gen = ++shot.prepGen;
    shot.prepared = { gen, order: pids, align: usedAlign, zoom: result.zoom, report: result.report, bitmaps, previewUrls };
    if (shot.disposed) this.disposePrepared(shot.prepared);
    shot.status = 'prepared';
    this.queueState();
  }

  renderParams(shot, msg) {
    if (!this.caps.video) throw new Error('このブラウザでは動画を作成できません');
    const order = this.frameOrder(shot, msg.order);
    const adjust = {};
    if (msg.adjust && typeof msg.adjust === 'object') {
      for (const pid of order) {
        const a = Object.hasOwn(msg.adjust, pid) ? cleanAdjust(msg.adjust[pid]) : null;
        if (a) adjust[pid] = a;
      }
    }
    return {
      order,
      align: msg.align !== false,
      mode: MODES.includes(msg.mode) ? msg.mode : 'boomerang',
      intervalMs: Math.round(clamp(msg.intervalMs, 50, 300, 120)),
      durationSec: clamp(msg.durationSec, 3, 6, 4),
      adjust,
    };
  }

  async render(shot, params) {
    if (this.destroyed || !this.shots.includes(shot) || shot.disposed) return;
    const pr = shot.prepared;
    const order = this.frameOrder(shot, params.order);
    const wantAlign = params.align && this.alignAvailable && !shot.alignFailed && order.length > 1;
    const sameOrder = pr && pr.order.length === order.length && pr.order.every((pid, i) => pid === order[i]);
    if (!pr || !sameOrder || pr.align !== wantAlign) {
      await this.prepare(shot, order, params.align);
    }
    const prepared = shot.prepared;
    if (!prepared || shot.disposed) return;
    const gen = ++shot.renderGen;
    shot.status = 'rendering';
    shot.error = null;
    shot.progress = 0;
    this.queueState();
    const seq = playbackSequence(prepared.order.length, params.mode, params.intervalMs, params.durationSec);
    let lastTick = 0;
    const { blob, mime, ext } = await encodeVideo({
      sources: prepared.bitmaps,
      adjust: prepared.order.map((pid) => params.adjust[pid] ?? null),
      seq,
      intervalMs: params.intervalMs,
      width: OUT_W,
      height: OUT_H,
      onProgress: (f) => {
        shot.progress = f;
        if (performance.now() - lastTick > 250) {
          lastTick = performance.now();
          this.queueState();
        }
      },
    });
    if (this.destroyed || !this.shots.includes(shot) || shot.disposed) return;
    if (shot.video) URL.revokeObjectURL(shot.video.url);
    const data = await blob.arrayBuffer(); // one copy, shared by every guest's send
    shot.video = {
      gen,
      blob,
      data,
      mime,
      ext,
      url: URL.createObjectURL(blob),
      params: { mode: params.mode, intervalMs: params.intervalMs, durationSec: params.durationSec },
    };
    shot.status = 'done';
    shot.progress = null;
    this.queueState();
    for (const p of this.participants.values()) {
      if (p.isHost) continue;
      p.videoSends = { key: `${shot.shotId}:${gen}`, count: 0, cids: new Set() };
      for (const cid of p.conns) this.queueVideo(shot, cid);
    }
  }

  /** Videos go out one connection at a time, so the host never holds many copies in send buffers. */
  queueVideo(shot, cid) {
    if (!shot.video || shot !== this.latestShot()) return;
    this.videoQueue = this.videoQueue.filter((j) => j.cid !== cid);
    this.videoQueue.push({ shot, cid });
    this.pumpVideos();
  }

  async pumpVideos() {
    if (this.videoSending) return;
    this.videoSending = true;
    try {
      while (this.videoQueue.length && !this.destroyed) {
        // Never compete with a shot being taken right now.
        if (this.latestShot()?.status === 'capturing') return;
        const { shot, cid } = this.videoQueue.shift();
        const v = shot.video;
        const info = this.conns.get(cid);
        const p = info && this.participants.get(info.pid);
        if (!v || !p || shot !== this.latestShot()) continue;
        const key = `${shot.shotId}:${v.gen}`;
        if (p.videoSends?.key !== key) p.videoSends = { key, count: 0, cids: new Set() };
        if (p.videoSends.count >= MAX_VIDEO_SENDS || p.videoSends.cids.has(cid)) continue;
        p.videoSends.count++;
        p.videoSends.cids.add(cid);
        this.net.send(cid, { t: 'video', shotId: shot.shotId, gen: v.gen, mime: v.mime, data: v.data });
        await this.net.drain(cid);
      }
    } finally {
      this.videoSending = false;
    }
  }

  disposePrepared(pr) {
    if (!pr) return;
    pr.bitmaps.forEach((b) => b.close());
    pr.previewUrls.forEach((u) => URL.revokeObjectURL(u));
  }

  dispose(shot) {
    clearTimeout(shot.finalizeTimer);
    shot.disposed = true;
    // Wait for a running job before freeing what it uses.
    shot.queue.finally(() => {
      this.disposePrepared(shot.prepared);
      shot.prepared = null;
      if (shot.video) URL.revokeObjectURL(shot.video.url);
      shot.video = null;
      shot.frames.clear();
    });
  }

  destroy() {
    if (this.destroyed) return;
    for (const p of this.participants.values()) {
      for (const c of p.conns) if (c !== LOCAL) this.net.send(c, { t: 'expired', reason: 'ホストがルームを終了しました' });
    }
    this.destroyed = true;
    this.shots.forEach((s) => this.dispose(s));
    setTimeout(() => this.net.destroy(), 500);
  }
}
