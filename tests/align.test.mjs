// Alignment tests (port of the server's align/test_align.py).
// Run: node --test tests/align.test.mjs
//
// package.json has "type": "module", so a plain require() would load the classic UMD
// scripts as ES modules (no `module`, no `__dirname`) and OpenCV.js would crash. loadCjs()
// evaluates them as CommonJS instead, with a createRequire()-based require.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = 1080;
const H = 1920;
const BIG_W = 1700;
const BIG_H = 2600;

function loadCjs(file) {
  const src = fs.readFileSync(file, 'utf8');
  const fn = vm.compileFunction(src, ['module', 'exports', 'require', '__dirname', '__filename'], {
    filename: file,
  });
  const mod = { exports: {} };
  fn.call(globalThis, mod, mod.exports, createRequire(file), path.dirname(file), file);
  return mod.exports;
}

/** OpenCV.js exports either a ready module, a promise, or an Emscripten Module with .then. */
function loadCv() {
  const cv = loadCjs(path.join(ROOT, 'vendor/opencv.js'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OpenCV.js did not initialize')), 60000);
    const done = (m) => {
      clearTimeout(timer);
      // Emscripten's Module.then is not a real promise: resolving with it would loop forever.
      if (m && typeof m.then === 'function' && !(m instanceof Promise)) delete m.then;
      resolve(m);
    };
    if (cv instanceof Promise) cv.then(done, reject);
    else if (typeof cv.then === 'function') cv.then(done);
    else if (cv.Mat) done(cv);
    else cv.onRuntimeInitialized = () => done(cv);
  });
}

let cv;
let BA;

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { random: next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo)) };
}

/** Textured scene on a larger canvas (RGBA Mat, caller deletes). */
function scene(seed = 1) {
  const r = rng(seed);
  const big = new cv.Mat(BIG_H, BIG_W, cv.CV_8UC4, new cv.Scalar(200, 200, 200, 255));
  for (let k = 0; k < 900; k++) {
    const x = r.int(0, BIG_W);
    const y = r.int(0, BIG_H);
    const col = new cv.Scalar(r.int(0, 255), r.int(0, 255), r.int(0, 255), 255);
    if (r.random() < 0.5) {
      cv.rectangle(big, new cv.Point(x, y), new cv.Point(x + r.int(8, 90), y + r.int(8, 90)), col, -1);
    } else {
      cv.circle(big, new cv.Point(x, y), r.int(5, 45), col, -1);
    }
  }
  for (let k = 0; k < 40; k++) {
    cv.putText(big, 'BC' + k, new cv.Point(r.int(0, 1500), r.int(50, 2550)),
      cv.FONT_HERSHEY_SIMPLEX, 2, new cv.Scalar(0, 0, 0, 255), 4);
  }
  return big;
}

/**
 * Smooth low-texture scene: big blurred blobs, almost no corners.
 * ECC accuracy on such scenes depends on the blob layout (1-8 px over seeds 1-10, same as the
 * Python implementation on the same pixels); seed 3 is a typical one.
 */
function smoothScene(seed = 3) {
  const r = rng(seed);
  const img = new cv.Mat(BIG_H, BIG_W, cv.CV_8UC4, new cv.Scalar(120, 120, 120, 255));
  for (let k = 0; k < 25; k++) {
    const c = new cv.Point(r.int(200, 1500), r.int(300, 2300));
    cv.circle(img, c, r.int(80, 260), new cv.Scalar(r.int(30, 230), r.int(30, 230), r.int(30, 230), 255), -1);
  }
  const out = new cv.Mat();
  cv.GaussianBlur(img, out, new cv.Size(0, 0), 25, 25, cv.BORDER_DEFAULT);
  img.delete();
  return out;
}

/** Map big-canvas coords to output coords: rotate/scale about the big canvas center. */
function similarity(rotDeg, scale, tx, ty) {
  const { mul } = BA.mat3;
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad) * scale;
  const s = Math.sin(rad) * scale;
  const pre = [1, 0, -BIG_W / 2, 0, 1, -BIG_H / 2, 0, 0, 1];
  const m = [c, -s, 0, s, c, 0, 0, 0, 1];
  const post = [1, 0, W / 2 + tx, 0, 1, H / 2 + ty, 0, 0, 1];
  return mul(mul(post, m), pre);
}

function render(big, m) {
  const M = cv.matFromArray(2, 3, cv.CV_64F, m.slice(0, 6));
  const dst = new cv.Mat();
  cv.warpAffine(big, dst, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_CONSTANT,
    new cv.Scalar(0, 0, 0, 255));
  const f = { data: new Uint8ClampedArray(dst.data), width: W, height: H };
  M.delete();
  dst.delete();
  return f;
}

const PTS = [];
for (const x of [0.3, 0.5, 0.7]) for (const y of [0.3, 0.5, 0.7]) PTS.push([W * x, H * y]);

function maxErr(a, b) {
  let e = 0;
  for (const [x, y] of PTS) {
    const p = BA.mat3.apply(a, x, y);
    const q = BA.mat3.apply(b, x, y);
    e = Math.max(e, Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]));
  }
  return e;
}

function px(frame, x, y) {
  const o = (y * frame.width + x) * 4;
  return Array.from(frame.data.subarray(o, o + 4));
}

const PARAMS = [
  [-3.0, 0.97, -40, 25],
  [1.5, 1.02, 30, -10],
  [0.0, 1.0, 0, 0],
  [2.5, 1.04, 55, 35],
  [-1.0, 0.95, -20, -45],
];
let Ms;
let imgs;
let chain;

before(async () => {
  const t0 = performance.now();
  cv = await loadCv();
  BA = loadCjs(path.join(ROOT, 'js/align-core.js'));
  const t1 = performance.now();
  const big = scene();
  Ms = PARAMS.map((p) => similarity(...p));
  imgs = Ms.map((m) => render(big, m));
  big.delete();
  console.log(`# opencv load ${(t1 - t0).toFixed(0)} ms, scene ${(performance.now() - t1).toFixed(0)} ms`);
});

test('chain alignment recovers known similarities (5 frames, 1080x1920)', () => {
  const t0 = performance.now();
  chain = BA.chainAlignment(cv, imgs, W, H);
  console.log(`# chainAlignment 5 frames: ${(performance.now() - t0).toFixed(0)} ms`);
  const { T, info, ref } = chain;
  assert.equal(ref, 2, 'reference is the middle frame');
  assert.deepEqual(info[2], { ok: true, ref: true });
  for (let i = 0; i < imgs.length; i++) {
    const expected = BA.mat3.mul(Ms[ref], BA.mat3.inv(Ms[i]));
    const err = maxErr(T[i], expected);
    console.log(`# frame ${i}: max error ${err.toFixed(2)} px ${JSON.stringify(info[i])}`);
    assert.ok(info[i].ok, `frame ${i} ok`);
    if (i !== ref) assert.equal(info[i].method, 'features');
    assert.ok(err < 3.0, `frame ${i} max error ${err.toFixed(2)} px`);
  }
});

test('zoom covers borders and stays within [1, MAX_ZOOM]', () => {
  const { T } = chain || BA.chainAlignment(cv, imgs, W, H);
  const zoom = BA.bestZoom(T, W, H);
  console.log(`# zoom ${zoom.toFixed(4)}`);
  assert.ok(zoom >= 1 && zoom <= BA.constants.MAX_ZOOM, `zoom=${zoom}`);
  assert.ok(zoom > 1, 'these frames do need some zoom');
  assert.ok(BA.insideAll(T, W, H, zoom));
  assert.ok(!BA.insideAll(T, W, H, zoom - 0.01), 'zoom is (close to) minimal');
  // Identity transforms need no zoom; an impossible set saturates at MAX_ZOOM.
  assert.equal(BA.bestZoom([BA.mat3.eye()], W, H), 1);
  assert.equal(BA.bestZoom([[1, 0, W, 0, 1, 0, 0, 0, 1]], W, H), BA.constants.MAX_ZOOM);
});

test('ECC fallback recovers a smooth-scene shift (direction checked)', () => {
  let t0 = performance.now();
  const smooth = smoothScene();
  console.log(`# smooth scene ${(performance.now() - t0).toFixed(0)} ms`);
  const sM = [similarity(0.0, 1.0, 0, 0), similarity(1.2, 1.01, 24, -18)];
  const simgs = sM.map((m) => render(smooth, m));
  smooth.delete();
  const fa = BA.computeFeatures(cv, simgs[1]);
  const fb = BA.computeFeatures(cv, simgs[0]);
  try {
    t0 = performance.now();
    const { m, info } = BA.eccLink(cv, fa.gray, fb.gray, W, H);
    console.log(`# eccLink ${(performance.now() - t0).toFixed(0)} ms ${JSON.stringify(info)}`);
    assert.ok(m, `ecc link found ${JSON.stringify(info)}`);
    assert.equal(info.method, 'ecc');
    const expected = BA.mat3.mul(sM[0], BA.mat3.inv(sM[1])); // frame 1 -> frame 0
    const err = maxErr(m, expected);
    const wrongDir = maxErr(BA.mat3.inv(m), expected);
    console.log(`# ecc max error ${err.toFixed(2)} px (inverse direction would be ${wrongDir.toFixed(1)} px)`);
    assert.ok(err < 4.0, `ecc max error ${err.toFixed(2)} px`);
    assert.ok(wrongDir > 20, 'the opposite direction is clearly wrong');
  } finally {
    BA.freeFeatures(fa);
    BA.freeFeatures(fb);
  }
  // Through the full chain: features fail on this scene, ECC takes over.
  // With 2 frames the reference is frame 0, so T[1] maps simgs[1] onto simgs[0].
  t0 = performance.now();
  const res = BA.chainAlignment(cv, simgs, W, H);
  const expected = BA.mat3.mul(sM[0], BA.mat3.inv(sM[1]));
  const chainErr = maxErr(res.T[1], expected);
  console.log(`# smooth chain ${(performance.now() - t0).toFixed(0)} ms, max error ${chainErr.toFixed(2)} px ${JSON.stringify(res.info)}`);
  assert.equal(res.ref, 0);
  assert.ok(res.info[1].ok);
  assert.equal(res.info[1].method, 'ecc');
  assert.ok(chainErr < 4.0, `chain max error ${chainErr.toFixed(2)} px`);
});

test('adjust: rotate +90 is clockwise on screen (CSS convention)', () => {
  const A = BA.adjustMatrix({ dx: 0.1, dy: -0.05, s: 1.2, r: 90 }, W, H);
  const [x, y] = BA.mat3.apply(A, W / 2 + 10, H / 2);
  assert.ok(Math.abs(x - (W / 2 + 0.1 * W)) < 1e-6, `x=${x}`);
  assert.ok(Math.abs(y - (H / 2 - 0.05 * H + 12)) < 1e-6, `y=${y}`);
  assert.ok(Math.abs(x - 648) < 1e-6 && Math.abs(y - 876) < 1e-6);
  assert.ok(BA.mat3.isIdentity(BA.adjustMatrix(null, W, H)));
  assert.ok(BA.mat3.isIdentity(BA.adjustMatrix({ dx: 0, dy: 0, s: 1, r: 0 }, W, H)));
});

test('RANSAC similarity: exact recovery with outliers, deterministic', () => {
  const r = rng(3);
  const truth = [0.98 * Math.cos(0.05), -0.98 * Math.sin(0.05), 12, 0.98 * Math.sin(0.05), 0.98 * Math.cos(0.05), -7];
  const src = [];
  const dst = [];
  for (let k = 0; k < 200; k++) {
    const x = r.random() * 540;
    const y = r.random() * 960;
    src.push(x, y);
    if (k % 3 === 0) dst.push(r.random() * 540, r.random() * 960); // outlier
    else dst.push(truth[0] * x + truth[1] * y + truth[2], truth[3] * x + truth[4] * y + truth[5]);
  }
  const a = BA.estimateSimilarityRansac(src, dst);
  const b = BA.estimateSimilarityRansac(src, dst);
  assert.deepEqual(a.m, b.m);
  assert.ok(a.inliers >= 133 && a.inliers <= 140, `inliers ${a.inliers}`);
  for (let k = 0; k < 6; k++) assert.ok(Math.abs(a.m[k] - truth[k]) < 1e-6, `m[${k}]`);
});

test('end to end: blank frame fails gracefully, output sizes, timing', () => {
  const grey = { data: new Uint8ClampedArray(W * H * 4).fill(128), width: W, height: H };
  const frames = [...imgs.slice(0, 3), grey];
  const res = BA.alignFrames(cv, frames, { align: true, adjust: null, full: true, previewWidth: 540 });
  assert.equal(res.ref, 1);
  assert.equal(res.report.length, 4);
  assert.ok(res.report[0].ok && res.report[2].ok);
  assert.equal(res.report[3].ok, false, 'blank frame reported as not aligned');
  assert.ok(res.report[3].reason);
  assert.equal(res.full.length, 4);
  assert.equal(res.preview.length, 4);
  for (const f of res.full) {
    assert.equal(f.width, W);
    assert.equal(f.height, H);
    assert.ok(f.data instanceof Uint8ClampedArray);
    assert.equal(f.data.length, W * H * 4);
  }
  for (const p of res.preview) {
    assert.equal(p.width, 540);
    assert.equal(p.height, 960);
    assert.equal(p.data.length, 540 * 960 * 4);
  }
  // Opaque output (alpha 255 everywhere, including black borders).
  assert.equal(px(res.full[0], 0, 0)[3], 255);

  // No full frames, previews only.
  const r2 = BA.alignFrames(cv, imgs.slice(0, 2), { align: true, full: false, previewWidth: 270 });
  assert.equal(r2.full, null);
  assert.equal(r2.preview[0].width, 270);
  assert.equal(r2.preview[0].height, 480);

  // Timing of the realistic job: 5 frames at 1080x1920, full + preview.
  const t0 = performance.now();
  const r5 = BA.alignFrames(cv, imgs, { align: true, adjust: null, full: true, previewWidth: 540 });
  const total = performance.now() - t0;
  console.log(`# alignFrames 5 frames 1080x1920 (full + 540 preview): ${total.toFixed(0)} ms, zoom ${r5.zoom.toFixed(3)}`);
  assert.ok(r5.report.every((r) => r.ok));
  assert.ok(r5.zoom > 1);
});

test('align:false skips alignment and renders identity', () => {
  const frames = imgs.slice(0, 3);
  const res = BA.alignFrames(cv, frames, { align: false, adjust: null, full: true, previewWidth: 0 });
  assert.equal(res.ref, 1);
  assert.equal(res.zoom, 1);
  assert.equal(res.preview, null);
  assert.deepEqual(res.report, frames.map(() => ({ ok: true, skipped: true })));
  let maxDiff = 0;
  const a = res.full[0].data;
  const b = frames[0].data;
  for (let k = 0; k < a.length; k += 97) maxDiff = Math.max(maxDiff, Math.abs(a[k] - b[k]));
  assert.ok(maxDiff <= 1, `identity render differs by ${maxDiff}`);
  // A single frame is never aligned either.
  const one = BA.alignFrames(cv, [frames[0]], { align: true, full: false, previewWidth: 0 });
  assert.deepEqual(one.report, [{ ok: true, skipped: true }]);
  assert.equal(one.full, null);
});

test('adjust is a second warp on the aligned output (black outside when shrinking)', () => {
  const frames = imgs.slice(0, 3);
  const base = BA.alignFrames(cv, frames, { align: false, full: true });
  const adj = BA.alignFrames(cv, frames, {
    align: false,
    full: true,
    adjust: [{ dx: 0, dy: 0, s: 0.5, r: 0 }, null, { dx: 0.1, dy: 0, s: 1, r: 0 }],
  });
  // Frame 1 has no adjustment: unchanged.
  assert.deepEqual(adj.full[1].data, base.full[1].data);
  // Frame 0 shrunk to half about the center: black (opaque) outside, content scaled inside.
  assert.deepEqual(px(adj.full[0], 5, 5), [0, 0, 0, 255]);
  assert.deepEqual(px(adj.full[0], W - 5, H - 5), [0, 0, 0, 255]);
  assert.deepEqual(px(adj.full[0], W / 2 - 280, H / 2), [0, 0, 0, 255]);
  let diff = 0;
  for (const [x, y] of [[W / 2, H / 2], [W / 2 + 100, H / 2 + 50], [W / 2 - 150, H / 2 - 200]]) {
    const p = px(adj.full[0], x, y);
    const q = px(base.full[0], W / 2 + 2 * (x - W / 2), H / 2 + 2 * (y - H / 2));
    for (let c = 0; c < 3; c++) diff += Math.abs(p[c] - q[c]);
  }
  assert.ok(diff < 3 * 3 * 40, `scaled content mismatch ${diff}`);
  // Frame 2 shifted right by 0.1 * W = 108 px; the left strip is black.
  assert.notDeepEqual(adj.full[2].data, base.full[2].data);
  assert.deepEqual(px(adj.full[2], 50, H / 2), [0, 0, 0, 255]);
  let same = 0;
  for (let y = 300; y < H - 300; y += 131) {
    for (let x = 200; x < W - 200; x += 117) {
      const p = px(adj.full[2], x + 108, y);
      const q = px(base.full[2], x, y);
      if (p.every((v, c) => Math.abs(v - q[c]) <= 2)) same++;
    }
  }
  assert.ok(same > 0.95 * Math.floor((H - 600) / 131 + 1) * Math.floor((W - 400) / 117 + 1), `shifted pixels ${same}`);

  // With alignment on, the adjustment is applied after align + zoom (two-stage).
  const z = BA.alignFrames(cv, frames, { align: true, full: true, adjust: [null, null, { s: 0.5 }] });
  const zb = BA.alignFrames(cv, frames, { align: true, full: true });
  assert.equal(z.zoom, zb.zoom);
  assert.deepEqual(px(z.full[2], 5, 5), [0, 0, 0, 255]);
  const c1 = px(z.full[2], W / 2 + 60, H / 2 + 60);
  const c2 = px(zb.full[2], W / 2 + 120, H / 2 + 120);
  assert.ok(c1.every((v, c) => Math.abs(v - c2[c]) <= 40), `${c1} vs ${c2}`);
});

after(() => {
  imgs = null;
});
