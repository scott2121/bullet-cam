// Main-thread client for the alignment worker (OpenCV.js runs off the UI thread).
//
//   warmUpAligner()                 start the worker early so the ~11 MB OpenCV.js downloads
//                                   and compiles while the user is still shooting.
//   alignInWorker(frames, opts)     -> { ref, zoom, report, full, preview }
//
// frames: [{ data: Uint8ClampedArray RGBA, width, height }] (all the same size). Their
// buffers are TRANSFERRED to the worker: the caller's arrays are detached afterwards.
// opts: { align, adjust, full, previewWidth } (see align-core.js alignFrames).

const DEFAULT_TIMEOUT_MS = 120000;

let worker = null;
let seq = 0;
const pending = new Map(); // id -> { resolve, reject, timer }
let readyPromise = null;

function failAll(err) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(id);
    p.reject(err);
  }
}

function resetWorker(err) {
  if (worker) {
    try {
      worker.terminate();
    } catch (_) { /* ignore */ }
  }
  worker = null;
  readyPromise = null;
  failAll(err);
}

function getWorker() {
  if (worker) return worker;
  let w;
  try {
    w = new Worker(new URL('./align-worker.js', import.meta.url));
  } catch (e) {
    throw new Error('Cannot start the alignment worker: ' + ((e && e.message) || e));
  }
  w.onmessage = (ev) => {
    const msg = ev.data || {};
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg);
    else p.reject(new Error(msg.error || 'alignment failed'));
  };
  w.onerror = (ev) => {
    // Script failed to load/parse, or an uncaught error inside the worker.
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const detail = ev && ev.message ? ev.message : 'the worker script could not be loaded';
    resetWorker(new Error('Alignment worker failed: ' + detail));
  };
  w.onmessageerror = () => {
    resetWorker(new Error('Alignment worker sent an unreadable message'));
  };
  worker = w;
  return w;
}

function request(payload, transfer, timeoutMs, onTimeout) {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = getWorker();
    } catch (e) {
      reject(e);
      return;
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      const err = new Error(`Alignment timed out after ${Math.round(timeoutMs / 1000)} s`);
      reject(err);
      if (onTimeout) onTimeout(err);
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      w.postMessage(Object.assign({ id }, payload), transfer || []);
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new Error('Cannot send frames to the alignment worker: ' + ((e && e.message) || e)));
    }
  });
}

/**
 * Starts the worker (singleton) and pings it so OpenCV.js is fetched and compiled early.
 * Resolves true once OpenCV is ready, false if it failed (never rejects).
 */
export function warmUpAligner(timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (readyPromise) return readyPromise;
  const p = request({ type: 'ping' }, [], timeoutMs).then(
    () => true,
    (err) => {
      console.warn('[align] warm-up failed:', err && err.message);
      if (readyPromise === p) readyPromise = null; // allow a retry later
      return false;
    },
  );
  readyPromise = p;
  return p;
}

/**
 * Aligns and renders the frames in the worker.
 * Resolves { ref, zoom, report, full, preview } (full/preview: arrays of
 * { data: Uint8ClampedArray RGBA, width, height } or null). Rejects with an Error on
 * worker failure or timeout (default 120 s, which includes loading OpenCV.js the first time).
 */
export async function alignInWorker(frames, opts = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!Array.isArray(frames) || !frames.length) throw new Error('no frames to align');
  const transfer = [];
  const seen = new Set();
  const plain = frames.map((f) => {
    const buf = f.data && f.data.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      transfer.push(buf);
    }
    return { data: f.data, width: f.width, height: f.height };
  });
  const msg = await request({ frames: plain, opts }, transfer, timeoutMs, (err) => {
    // A stuck job blocks every later one: restart the worker.
    resetWorker(err);
  });
  return { ref: msg.ref, zoom: msg.zoom, report: msg.report, full: msg.full, preview: msg.preview };
}
