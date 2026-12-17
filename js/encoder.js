// Turns the aligned frames into a video, in the browser.
// Preferred: WebCodecs H.264 + MP4 container (Chrome/Edge, Safari 16.4+), 30 fps, no audio.
// Fallback: MediaRecorder on a canvas stream (real time; MP4 on Safari, WebM elsewhere).

import { drawAdjusted } from './preview.js';

const FPS = 30;
const AVC_CODECS = ['avc1.640033', 'avc1.640028', 'avc1.4d0033', 'avc1.4d0028', 'avc1.42e033', 'avc1.42e028', 'avc1.42e01f'];

let muxerModule = null;
const loadMuxer = () => (muxerModule ??= import('../vendor/mp4-muxer.mjs'));

async function pickAvcConfig(width, height) {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const codec of AVC_CODECS) {
    const config = { codec, width, height, bitrate: 10_000_000, framerate: FPS, avc: { format: 'avc' }, hardwareAcceleration: 'no-preference' };
    try {
      const { supported } = await VideoEncoder.isConfigSupported(config);
      if (supported) return config;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

/** Which image to show at output frame k (constant 30 fps grid over the step sequence). */
function framePlan(seq, intervalMs) {
  const totalMs = seq.length * intervalMs;
  const count = Math.max(1, Math.round((totalMs / 1000) * FPS));
  return Array.from({ length: count }, (_, k) => seq[Math.min(seq.length - 1, Math.floor(((k + 0.5) * 1000) / FPS / intervalMs))]);
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function paint(ctx, source, adjust) {
  const { width: W, height: H } = ctx.canvas;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  drawAdjusted(ctx, source, adjust);
}

/**
 * sources: drawable images (ImageBitmap / canvas), one per frame, all the same aspect ratio.
 * adjust: per-source manual adjustment ({dx,dy,s,r} or null), applied like the preview.
 * seq: source index per step; each step lasts intervalMs.
 * Returns { blob, mime, ext }.
 */
export async function encodeVideo({ sources, adjust, seq, intervalMs, width = 1080, height = 1920, onProgress }) {
  // Phone hardware encoders differ in the portrait sizes they accept; try smaller ones before giving up on H.264.
  const sizes = [
    [width, height],
    [720, 1280],
    [612, 1088],
    [540, 960],
  ].filter(([w], i, all) => w <= width && all.findIndex(([x]) => x === w) === i);
  for (const [w, h] of sizes) {
    const config = await pickAvcConfig(w, h);
    if (!config) continue;
    try {
      return await encodeWithWebCodecs({ config, sources, adjust, seq, intervalMs, onProgress });
    } catch (err) {
      console.warn(`WebCodecs failed at ${w}x${h}`, err);
    }
  }
  return encodeWithMediaRecorder({ sources, adjust, seq, intervalMs, width: Math.min(width, 1080), height: Math.min(height, 1920), onProgress });
}

async function encodeWithWebCodecs({ config, sources, adjust, seq, intervalMs, onProgress }) {
  const { Muxer, ArrayBufferTarget } = await loadMuxer();
  const { width, height } = config;
  const frameUs = 1_000_000 / FPS;
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: FPS },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  let failure = null;
  let chunks = 0;
  const encoder = new VideoEncoder({
    // An exception thrown here would not reach `error`, so it is caught and remembered.
    output: (chunk, meta) => {
      try {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        muxer.addVideoChunkRaw(data, chunk.type, chunk.timestamp, chunk.duration ?? Math.round(frameUs), meta);
        chunks++;
      } catch (e) {
        failure ??= e;
      }
    },
    error: (e) => (failure ??= e),
  });
  const canvas = makeCanvas(width, height);
  try {
    encoder.configure(config);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    const plan = framePlan(seq, intervalMs);
    for (let k = 0; k < plan.length; k++) {
      if (failure) throw failure;
      paint(ctx, sources[plan[k]], adjust?.[plan[k]]);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(k * frameUs), duration: Math.round(frameUs) });
      try {
        encoder.encode(frame, { keyFrame: k % FPS === 0 });
      } finally {
        frame.close();
      }
      // Back-pressure: do not queue the whole video in the encoder at once.
      while (encoder.encodeQueueSize > 4 && !failure) await new Promise((r) => setTimeout(r, 2));
      onProgress?.((k + 1) / plan.length);
    }
    await encoder.flush();
    if (failure) throw failure;
    if (chunks === 0) throw new Error('the encoder produced no data');
    muxer.finalize();
    return { blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }), mime: 'video/mp4', ext: 'mp4' };
  } finally {
    if (encoder.state !== 'closed') encoder.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function encodeWithMediaRecorder({ sources, adjust, seq, intervalMs, width, height, onProgress }) {
  if (typeof MediaRecorder === 'undefined') throw new Error('このブラウザでは動画を作成できません');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) =>
    MediaRecorder.isTypeSupported(m),
  );
  if (!mime) throw new Error('このブラウザでは動画を作成できません');
  paint(ctx, sources[seq[0]], adjust?.[seq[0]]);
  const stream = canvas.captureStream(FPS);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 10_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));
  rec.start();
  // Real-time playback of the sequence onto the recorded canvas.
  const t0 = performance.now();
  const total = seq.length * intervalMs;
  await new Promise((resolve) => {
    const tick = () => {
      const t = performance.now() - t0;
      if (t >= total) return resolve();
      const step = Math.min(seq.length - 1, Math.floor(t / intervalMs));
      paint(ctx, sources[seq[step]], adjust?.[seq[step]]);
      onProgress?.(t / total);
      setTimeout(tick, 1000 / FPS / 2);
    };
    tick();
  });
  rec.stop();
  await stopped;
  for (const t of stream.getTracks()) t.stop();
  const type = mime.split(';')[0];
  return { blob: new Blob(chunks, { type }), mime: type, ext: type === 'video/mp4' ? 'mp4' : 'webm' };
}
