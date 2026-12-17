/*
 * Alignment worker (classic Worker; created by align-client.js).
 *
 * Messages in:
 *   { id, type: 'ping' }                    -> { id, ok: true, ready: true } once OpenCV is loaded
 *   { id, frames, opts }                    -> { id, ok: true, ref, zoom, report, full, preview }
 *                                              (output pixel buffers are transferred)
 * On failure:                               -> { id, ok: false, error: message }
 */
/* global importScripts, BulletAlign */
'use strict';

let loadError = null;
try {
  importScripts('../vendor/opencv.js', './align-core.js');
} catch (e) {
  loadError = e;
}

const cvReady = new Promise((resolve, reject) => {
  if (loadError) {
    reject(new Error('Failed to load OpenCV.js: ' + (loadError.message || loadError)));
    return;
  }
  const cv = self.cv;
  if (!cv) {
    reject(new Error('OpenCV.js did not define cv'));
    return;
  }
  const done = (m) => {
    // Emscripten's Module.then is not a real promise: resolving with an object that still
    // has it would make the Promise machinery call it forever.
    if (m && typeof m.then === 'function' && !(m instanceof Promise)) delete m.then;
    self.cv = m;
    resolve(m);
  };
  try {
    cv.onAbort = (what) => reject(new Error('OpenCV.js aborted: ' + what));
  } catch (_) { /* ignore */ }
  if (cv instanceof Promise) cv.then(done, reject);
  else if (typeof cv.then === 'function') cv.then(done);
  else if (cv.Mat) done(cv);
  else cv.onRuntimeInitialized = () => done(cv);
});
cvReady.catch(() => {}); // reported per message

function messageOf(cv, e) {
  if (typeof BulletAlign !== 'undefined' && BulletAlign.errorMessage) return BulletAlign.errorMessage(cv, e);
  return (e && e.message) || String(e);
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  const id = msg.id;
  let cv = null;
  try {
    cv = await cvReady;
    if (msg.type === 'ping') {
      self.postMessage({ id, ok: true, ready: true });
      return;
    }
    if (!Array.isArray(msg.frames)) throw new Error('frames missing');
    const res = BulletAlign.alignFrames(cv, msg.frames, msg.opts || {});
    const transfer = [];
    for (const list of [res.full, res.preview]) {
      if (list) for (const f of list) transfer.push(f.data.buffer);
    }
    self.postMessage(
      { id, ok: true, ref: res.ref, zoom: res.zoom, report: res.report, full: res.full, preview: res.preview },
      transfer,
    );
  } catch (e) {
    self.postMessage({ id, ok: false, error: messageOf(cv, e) });
  }
};
