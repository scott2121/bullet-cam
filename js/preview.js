// Host-side preview of the finished video, before it is rendered on the server.
// Mirrors server/media.ts playbackSequence() and align.py's manual adjustment
// (translate(dx*W, dy*H) rotate(r) scale(s) about the center).

export const MODE_LABELS = {
  boomerang: 'ブーメラン ①②③④③②',
  slide: 'スライド ①→④（最後で止まる）',
  loop: 'ループ ①②③④①②…',
  reverse: '逆回転 ④③②①④③…',
};

export function playbackSequence(n, mode, intervalMs, durationSec) {
  if (n <= 0) return [];
  const asc = [...Array(n).keys()];
  const steps = Math.max(n, Math.round((durationSec * 1000) / intervalMs));
  if (mode === 'slide') return asc.concat(Array(Math.max(0, steps - n)).fill(n - 1));
  let cycle;
  if (mode === 'reverse') cycle = asc.slice().reverse();
  else if (mode === 'loop') cycle = asc;
  else cycle = n > 2 ? asc.concat(asc.slice(1, -1).reverse()) : asc;
  const out = [];
  while (out.length < steps) out.push(cycle[out.length % cycle.length]);
  return out;
}

export function drawAdjusted(ctx, img, adj, alpha = 1) {
  const { width: W, height: H } = ctx.canvas;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(W / 2 + (adj?.dx ?? 0) * W, H / 2 + (adj?.dy ?? 0) * H);
  ctx.rotate(((adj?.r ?? 0) * Math.PI) / 180);
  ctx.scale(adj?.s ?? 1, adj?.s ?? 1);
  ctx.drawImage(img, -W / 2, -H / 2, W, H);
  ctx.restore();
}

export class PreviewPlayer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.frames = []; // [{ pid, img }]
    this.adjust = {};
    this.mode = 'boomerang';
    this.intervalMs = 120;
    this.durationSec = 4;
    this.onion = null; // { pid, basePid } — overlay mode for manual alignment
    this.step = 0;
    this.timer = null;
    this.cache = new Map(); // url -> HTMLImageElement
  }

  image(url) {
    let img = this.cache.get(url);
    if (!img) {
      img = new Image();
      img.decoding = 'async';
      img.src = url;
      img.onload = () => this.drawNow();
      this.cache.set(url, img);
    }
    return img;
  }

  setFrames(list) {
    const keep = new Set(list.map((f) => f.url));
    for (const url of this.cache.keys()) if (!keep.has(url)) this.cache.delete(url);
    this.frames = list.map(({ pid, url }) => ({ pid, img: this.image(url) }));
    this.restart();
  }

  configure({ mode, intervalMs, durationSec, adjust, onion }) {
    if (mode) this.mode = mode;
    if (intervalMs) this.intervalMs = intervalMs;
    if (durationSec) this.durationSec = durationSec;
    if (adjust) this.adjust = adjust;
    this.onion = onion ?? null;
    this.restart();
  }

  restart() {
    clearInterval(this.timer);
    this.step = 0;
    this.drawNow();
    if (this.onion || this.frames.length < 2) return;
    this.timer = setInterval(() => {
      this.step++;
      this.drawNow();
    }, this.intervalMs);
  }

  drawNow() {
    const { ctx, canvas } = this;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!this.frames.length) return;
    const ready = (f) => f && f.img.complete && f.img.naturalWidth > 0;
    if (this.onion) {
      const base = this.frames.find((f) => f.pid === this.onion.basePid);
      const top = this.frames.find((f) => f.pid === this.onion.pid);
      if (ready(base)) drawAdjusted(ctx, base.img, this.adjust[base.pid]);
      if (ready(top)) drawAdjusted(ctx, top.img, this.adjust[top.pid], base && base !== top ? 0.5 : 1);
      // Crosshair helps lining up the subject.
      ctx.strokeStyle = 'rgba(255,255,255,.7)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(canvas.width / 2, 0);
      ctx.lineTo(canvas.width / 2, canvas.height);
      ctx.moveTo(0, canvas.height / 2);
      ctx.lineTo(canvas.width, canvas.height / 2);
      ctx.stroke();
      return;
    }
    const seq = playbackSequence(this.frames.length, this.mode, this.intervalMs, this.durationSec);
    const f = this.frames[seq[this.step % seq.length]];
    if (ready(f)) drawAdjusted(ctx, f.img, this.adjust[f.pid]);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
