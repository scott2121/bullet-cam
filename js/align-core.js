/*
 * Frame alignment for bullet-cam, in the browser (OpenCV.js).
 *
 * Port of the server's align/align.py. Classic script, no DOM: load it with
 * importScripts() in a Worker (it sets self.BulletAlign) or require() it in Node.
 *
 * Pipeline per frame i (all in output pixel coordinates, frames already W x H):
 *   final_i = Adjust_i o Zoom o Align_i
 *   - Align: similarity mapping frame i onto the reference (middle) frame, estimated
 *     from ORB features near the crosshair, chained through neighbours. ECC fallback
 *     for low-texture scenes.
 *   - Zoom: one shared center zoom so warped frames have no empty borders.
 *   - Adjust: the manual nudge from the UI, applied last about the center, exactly
 *     like CSS `translate(dx*W, dy*H) rotate(r deg) scale(s)` (origin = center).
 * Rendered in two warps like align.py: warpAffine(img, Z@T_i), then (only if the
 * adjustment is not the identity) warpAffine(result, A_i), black outside.
 *
 * Matrices are plain arrays of 9 numbers, row-major 3x3.
 */
(function (root) {
  'use strict';

  // Feature matching runs on a half-size copy: fast and robust enough.
  const WORK_SCALE = 0.5;
  const ECC_SCALE = 0.25; // relative to the output frame
  const MIN_INLIERS = 12;
  const MAX_ROT_DEG = 20.0;
  const MIN_SCALE = 0.75;
  const MAX_SCALE = 1.33;
  const MAX_SHIFT_FRAC = 0.35;
  const MAX_ZOOM = 1.6;
  const RATIO = 0.75;
  const RANSAC_THRESH = 3.0; // px at work scale
  const RANSAC_MAX_ITERS = 2000;
  const RANSAC_CONFIDENCE = 0.995;
  const RANSAC_SEED = 12345;
  const ORB_FEATURES = 4000;
  const ORB_FAST_THRESHOLD = 10;
  // cv.TermCriteria types (COUNT = 1, EPS = 2); not exported as constants by OpenCV.js.
  const TERM_COUNT = 1;
  const TERM_EPS = 2;

  // ---------------------------------------------------------------- 3x3 math

  function eye3() {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }

  function mul3(a, b) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
      }
    }
    return r;
  }

  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (!det) throw new Error('singular matrix');
    const k = 1 / det;
    return [
      A * k, -(b * i - c * h) * k, (b * f - c * e) * k,
      B * k, (a * i - c * g) * k, -(a * f - c * d) * k,
      C * k, -(a * h - b * g) * k, (a * e - b * d) * k,
    ];
  }

  /** Applies a 3x3 (perspective-aware) to a point, returns [x, y]. */
  function applyPoint(m, x, y) {
    const w = m[6] * x + m[7] * y + m[8];
    return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
  }

  function allclose(a, b) {
    // numpy.allclose defaults: |a - b| <= atol + rtol * |b|
    for (let k = 0; k < 9; k++) {
      if (!(Math.abs(a[k] - b[k]) <= 1e-8 + 1e-5 * Math.abs(b[k]))) return false;
    }
    return true;
  }

  function isIdentity(m) {
    return allclose(m, eye3());
  }

  function describe(m) {
    const a = m[0];
    const b = m[3];
    return {
      scale: Math.hypot(a, b),
      rot: (Math.atan2(b, a) * 180) / Math.PI,
      tx: m[2],
      ty: m[5],
    };
  }

  /** Rejects transforms no hand-held neighbour could produce (bad matches). */
  function plausible(m, W, H) {
    const d = describe(m);
    return (
      MIN_SCALE <= d.scale && d.scale <= MAX_SCALE &&
      Math.abs(d.rot) <= MAX_ROT_DEG &&
      Math.abs(d.tx) <= MAX_SHIFT_FRAC * W + W * Math.abs(1 - d.scale) &&
      Math.abs(d.ty) <= MAX_SHIFT_FRAC * H + H * Math.abs(1 - d.scale)
    );
  }

  function centerZoom(z, W, H) {
    return [z, 0, (W / 2) * (1 - z), 0, z, (H / 2) * (1 - z), 0, 0, 1];
  }

  function num(v, dflt) {
    const n = Number(v);
    return n ? n : dflt; // like Python's `float(x or default)`: 0/null/NaN -> default
  }

  /** Matches CSS `translate(dx*W, dy*H) rotate(r) scale(s)` with transform-origin: center. */
  function adjustMatrix(adj, W, H) {
    if (!adj) return eye3();
    const dx = num(adj.dx, 0);
    const dy = num(adj.dy, 0);
    const s = num(adj.s, 1);
    const r = (num(adj.r, 0) * Math.PI) / 180;
    const cx = W / 2;
    const cy = H / 2;
    const c = Math.cos(r) * s;
    const si = Math.sin(r) * s;
    const toOrigin = [1, 0, -cx, 0, 1, -cy, 0, 0, 1];
    const rs = [c, -si, 0, si, c, 0, 0, 0, 1];
    const back = [1, 0, cx + dx * W, 0, 1, cy + dy * H, 0, 0, 1];
    return mul3(mul3(back, rs), toOrigin);
  }

  // ---------------------------------------------------------- geometry tests

  /** Like cv.pointPolygonTest(..., false) >= 0: inside or on the edge counts. */
  function pointInPolygon(poly, x, y) {
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const [x0, y0] = poly[i];
      const [x1, y1] = poly[(i + 1) % n];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((x - x0) * dx + (y - y0) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = x0 + t * dx - x;
      const ey = y0 + t * dy - y;
      if (ex * ex + ey * ey <= 1e-12) return true; // on the edge
    }
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = poly[i];
      const [xj, yj] = poly[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /** Is the centered output window at zoom z covered by every warped frame? */
  function insideAll(T, W, H, z) {
    const hw = W / (2 * z);
    const hh = H / (2 * z);
    const cx = W / 2;
    const cy = H / 2;
    const win = [[cx - hw, cy - hh], [cx + hw, cy - hh], [cx + hw, cy + hh], [cx - hw, cy + hh]];
    const corners = [[0, 0], [W, 0], [W, H], [0, H]];
    for (const t of T) {
      const quad = corners.map(([x, y]) => applyPoint(t, x, y));
      for (const [px, py] of win) {
        if (!pointInPolygon(quad, px, py)) return false;
      }
    }
    return true;
  }

  function bestZoom(T, W, H) {
    if (insideAll(T, W, H, 1.0)) return 1.0;
    if (!insideAll(T, W, H, MAX_ZOOM)) return MAX_ZOOM;
    let lo = 1.0;
    let hi = MAX_ZOOM;
    for (let k = 0; k < 20; k++) {
      const mid = (lo + hi) / 2;
      if (insideAll(T, W, H, mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  }

  // ------------------------------------------------------- RANSAC similarity

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Least-squares 4-DOF similarity (no reflection) over the selected pairs. */
  function fitSimilarity(src, dst, idx) {
    const n = idx.length;
    if (n < 2) return null;
    let mpx = 0, mpy = 0, mqx = 0, mqy = 0;
    for (const k of idx) {
      mpx += src[2 * k]; mpy += src[2 * k + 1];
      mqx += dst[2 * k]; mqy += dst[2 * k + 1];
    }
    mpx /= n; mpy /= n; mqx /= n; mqy /= n;
    let sxx = 0, sa = 0, sb = 0;
    for (const k of idx) {
      const px = src[2 * k] - mpx, py = src[2 * k + 1] - mpy;
      const qx = dst[2 * k] - mqx, qy = dst[2 * k + 1] - mqy;
      sxx += px * px + py * py;
      sa += px * qx + py * qy;
      sb += px * qy - py * qx;
    }
    if (!(sxx > 1e-12)) return null;
    const a = sa / sxx;
    const b = sb / sxx;
    return [a, -b, mqx - (a * mpx - b * mpy), b, a, mqy - (b * mpx + a * mpy), 0, 0, 1];
  }

  function inlierSet(m, src, dst, thr2) {
    const out = [];
    const n = src.length / 2;
    for (let k = 0; k < n; k++) {
      const x = src[2 * k], y = src[2 * k + 1];
      const ex = m[0] * x + m[1] * y + m[2] - dst[2 * k];
      const ey = m[3] * x + m[4] * y + m[5] - dst[2 * k + 1];
      if (ex * ex + ey * ey <= thr2) out.push(k);
    }
    return out;
  }

  /**
   * RANSAC 4-DOF similarity (stand-in for cv2.estimateAffinePartial2D, which OpenCV.js lacks).
   * src/dst: flat [x0, y0, x1, y1, ...]. Deterministic (fixed-seed PRNG).
   * Returns { m (3x3) | null, inliers (count), mask (Uint8Array) }.
   */
  function estimateSimilarityRansac(src, dst, opts) {
    const o = opts || {};
    const thr = o.threshold != null ? o.threshold : RANSAC_THRESH;
    const maxIters = o.maxIters != null ? o.maxIters : RANSAC_MAX_ITERS;
    const conf = o.confidence != null ? o.confidence : RANSAC_CONFIDENCE;
    const rand = mulberry32(o.seed != null ? o.seed : RANSAC_SEED);
    const n = Math.min(src.length, dst.length) / 2;
    const thr2 = thr * thr;
    const empty = { m: null, inliers: 0, mask: new Uint8Array(n) };
    if (n < 2) return empty;

    let best = null;
    let bestCount = 0;
    let iters = maxIters;
    for (let it = 0; it < iters; it++) {
      const i = Math.floor(rand() * n);
      let j = Math.floor(rand() * (n - 1));
      if (j >= i) j++;
      const p1x = src[2 * i], p1y = src[2 * i + 1], p2x = src[2 * j], p2y = src[2 * j + 1];
      const q1x = dst[2 * i], q1y = dst[2 * i + 1], q2x = dst[2 * j], q2y = dst[2 * j + 1];
      const dpx = p2x - p1x, dpy = p2y - p1y, dqx = q2x - q1x, dqy = q2y - q1y;
      const d2 = dpx * dpx + dpy * dpy;
      if (d2 < 4 || dqx * dqx + dqy * dqy < 4) continue; // degenerate sample (< 2 px apart)
      const a = (dpx * dqx + dpy * dqy) / d2;
      const b = (dpx * dqy - dpy * dqx) / d2;
      const tx = q1x - (a * p1x - b * p1y);
      const ty = q1y - (b * p1x + a * p1y);
      let count = 0;
      for (let k = 0; k < n; k++) {
        const x = src[2 * k], y = src[2 * k + 1];
        const ex = a * x - b * y + tx - dst[2 * k];
        const ey = b * x + a * y + ty - dst[2 * k + 1];
        if (ex * ex + ey * ey <= thr2) count++;
      }
      if (count > bestCount) {
        bestCount = count;
        best = [a, -b, tx, b, a, ty, 0, 0, 1];
        // Adaptive number of iterations, like OpenCV's RANSACUpdateNumIters.
        const w = count / n;
        const denom = Math.log(1 - w * w);
        if (w >= 1) iters = Math.min(iters, it + 1);
        else if (denom < 0) iters = Math.min(iters, Math.ceil(Math.log(1 - conf) / denom));
      }
    }
    if (!best || bestCount < 2) return empty;

    // Least-squares refit on the inliers, repeated until the inlier set settles.
    let m = best;
    let idx = inlierSet(m, src, dst, thr2);
    for (let round = 0; round < 5; round++) {
      const refit = fitSimilarity(src, dst, idx);
      if (!refit) break;
      const next = inlierSet(refit, src, dst, thr2);
      if (next.length < idx.length) break; // refit got worse: keep the previous model
      const same = next.length === idx.length && next.every((v, k) => v === idx[k]);
      m = refit;
      idx = next;
      if (same) break;
    }
    const mask = new Uint8Array(n);
    for (const k of idx) mask[k] = 1;
    return { m, inliers: idx.length, mask };
  }

  // --------------------------------------------------------------- OpenCV bits

  function errorMessage(cv, e) {
    if (e == null) return 'unknown error';
    if (typeof e === 'number') {
      try {
        if (cv && typeof cv.exceptionFromPtr === 'function') return cv.exceptionFromPtr(e).msg;
      } catch (_) { /* ignore */ }
      return 'OpenCV error (code ' + e + ')';
    }
    if (typeof e === 'string') return e;
    return e.message || e.msg || String(e);
  }

  function frameToMat(cv, f) {
    const data = f.data instanceof ArrayBuffer ? new Uint8Array(f.data) : f.data;
    if (!data || data.length !== f.width * f.height * 4) {
      throw new Error('frame data must be RGBA ' + f.width + 'x' + f.height);
    }
    const m = new cv.Mat(f.height, f.width, cv.CV_8UC4);
    m.data.set(data);
    return m;
  }

  function matToFrame(m) {
    return { data: new Uint8ClampedArray(m.data), width: m.cols, height: m.rows };
  }

  /** Features near the crosshair: that is where everyone aimed, i.e. the subject. */
  function centerMask(cv, h, w) {
    const mask = cv.Mat.zeros(h, w, cv.CV_8U);
    const x0 = Math.floor(w * 0.18), x1 = Math.floor(w * 0.82);
    const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.85);
    const d = mask.data;
    for (let y = y0; y < y1; y++) d.fill(255, y * w + x0, y * w + x1);
    return mask;
  }

  function makeDetector(cv) {
    const orb = new cv.ORB();
    orb.setMaxFeatures(ORB_FEATURES);
    orb.setFastThreshold(ORB_FAST_THRESHOLD);
    return orb;
  }

  /**
   * Work-scale CLAHE grayscale + ORB keypoints/descriptors in the center mask.
   * Returns { pts: Float64Array [x,y,...] (work scale), count, desc: cv.Mat, gray: cv.Mat }.
   * Release with freeFeatures().
   */
  function computeFeatures(cv, frame, detector) {
    const own = !detector;
    const det = detector || makeDetector(cv);
    let src = null, full = null, mask = null, kps = null, clahe = null;
    let gray = null, desc = null;
    try {
      src = frameToMat(cv, frame);
      full = new cv.Mat();
      cv.cvtColor(src, full, cv.COLOR_RGBA2GRAY);
      src.delete(); src = null;
      const ws = Math.round(frame.width * WORK_SCALE);
      const hs = Math.round(frame.height * WORK_SCALE);
      gray = new cv.Mat();
      cv.resize(full, gray, new cv.Size(ws, hs), 0, 0, cv.INTER_AREA);
      clahe = new cv.CLAHE(2.0, new cv.Size(8, 8));
      clahe.apply(gray, gray);
      mask = centerMask(cv, hs, ws);
      kps = new cv.KeyPointVector();
      desc = new cv.Mat();
      det.detectAndCompute(gray, mask, kps, desc);
      const count = kps.size();
      const pts = new Float64Array(count * 2);
      for (let k = 0; k < count; k++) {
        const p = kps.get(k).pt;
        pts[2 * k] = p.x;
        pts[2 * k + 1] = p.y;
      }
      const out = { pts, count, desc, gray };
      desc = null; gray = null; // ownership moves to the caller
      return out;
    } finally {
      if (src) src.delete();
      if (full) full.delete();
      if (mask) mask.delete();
      if (kps) kps.delete();
      if (clahe) clahe.delete();
      if (gray) gray.delete();
      if (desc) desc.delete();
      if (own) det.delete();
    }
  }

  function freeFeatures(f) {
    if (!f) return;
    if (f.desc && !f.desc.isDeleted()) f.desc.delete();
    if (f.gray && !f.gray.isDeleted()) f.gray.delete();
  }

  /** Similarity mapping image A onto image B (output pixel coords), or { m: null, info }. */
  function estimateLink(cv, fa, fb, W, H, matcher) {
    if (!fa.desc || !fb.desc || fa.desc.empty() || fb.desc.empty() ||
        fa.count < MIN_INLIERS || fb.count < MIN_INLIERS) {
      return { m: null, info: { reason: 'few-features', inliers: 0 } };
    }
    const own = !matcher;
    const bf = matcher || new cv.BFMatcher(cv.NORM_HAMMING, false);
    const pairs = new cv.DMatchVectorVector();
    const src = [];
    const dst = [];
    try {
      bf.knnMatch(fa.desc, fb.desc, pairs, 2);
      const n = pairs.size();
      for (let k = 0; k < n; k++) {
        const p = pairs.get(k);
        try {
          if (p.size() === 2) {
            const m0 = p.get(0);
            const m1 = p.get(1);
            if (m0.distance < RATIO * m1.distance) {
              src.push(fa.pts[2 * m0.queryIdx], fa.pts[2 * m0.queryIdx + 1]);
              dst.push(fb.pts[2 * m0.trainIdx], fb.pts[2 * m0.trainIdx + 1]);
            }
          }
        } finally {
          p.delete();
        }
      }
    } finally {
      pairs.delete();
      if (own) bf.delete();
    }
    const good = src.length / 2;
    if (good < MIN_INLIERS) return { m: null, info: { reason: 'few-matches', inliers: good } };
    const r = estimateSimilarityRansac(src, dst);
    if (!r.m || r.inliers < MIN_INLIERS) {
      return { m: null, info: { reason: 'no-model', inliers: r.inliers } };
    }
    // Back to full output resolution: linear part unchanged, translation scaled.
    const m = r.m.slice();
    m[2] /= WORK_SCALE;
    m[5] /= WORK_SCALE;
    const d = describe(m);
    if (!plausible(m, W, H)) {
      return { m: null, info: Object.assign({ reason: 'implausible', inliers: r.inliers }, d) };
    }
    return { m, info: Object.assign({ method: 'features', inliers: r.inliers }, d) };
  }

  /**
   * Intensity-based fallback for scenes with few features (plain walls, smooth subjects).
   * Estimates an affine warp of the central region with ECC and keeps its similarity part.
   * ga/gb are the WORK_SCALE grayscale Mats; the result maps A onto B in output pixels.
   */
  function eccLink(cv, ga, gb, W, H) {
    const f = ECC_SCALE / WORK_SCALE;
    let a8 = null, b8 = null, a = null, b = null, mask = null, warp = null;
    try {
      const w = Math.round(ga.cols * f);
      const h = Math.round(ga.rows * f);
      a8 = new cv.Mat();
      b8 = new cv.Mat();
      cv.resize(ga, a8, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
      cv.resize(gb, b8, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
      a = new cv.Mat();
      b = new cv.Mat();
      a8.convertTo(a, cv.CV_32F);
      b8.convertTo(b, cv.CV_32F);
      mask = centerMask(cv, h, w);
      warp = cv.Mat.eye(2, 3, cv.CV_32F);
      const criteria = new cv.TermCriteria(TERM_EPS | TERM_COUNT, 200, 1e-5);
      let cc;
      try {
        // warp maps template (b) coords -> input (a) coords
        cc = cv.findTransformECC(b, a, warp, cv.MOTION_AFFINE, criteria, mask, 5);
      } catch (e) {
        return { m: null, info: { reason: 'ecc-failed', inliers: 0 } };
      }
      if (!(cc >= 0.6)) return { m: null, info: { reason: 'ecc-weak', inliers: 0, cc } };
      const wd = warp.data32F;
      const m = inv3([wd[0], wd[1], wd[2], wd[3], wd[4], wd[5], 0, 0, 1]); // a -> b
      // Nearest similarity to the affine linear part.
      const sa = (m[0] + m[4]) / 2;
      const sb = (m[3] - m[1]) / 2;
      const sim = [sa, -sb, m[2] / ECC_SCALE, sb, sa, m[5] / ECC_SCALE, 0, 0, 1];
      return { m: sim, info: { method: 'ecc', cc } };
    } finally {
      for (const x of [a8, b8, a, b, mask, warp]) if (x) x.delete();
    }
  }

  /**
   * 3x3 transforms mapping each frame onto the reference (middle) frame.
   * Returns { T, info, ref }.
   */
  function chainAlignment(cv, frames, W, H) {
    const n = frames.length;
    const ref = (n - 1) >> 1;
    const T = frames.map(() => eye3());
    const info = frames.map((_, i) => (i === ref ? { ok: true, ref: true } : null));
    if (n < 2) return { T, info, ref };
    const detector = makeDetector(cv);
    const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
    const feats = [];
    try {
      for (const fr of frames) feats.push(computeFeatures(cv, fr, detector));
      const order = [];
      for (let i = ref - 1; i >= 0; i--) order.push(i);
      for (let i = ref + 1; i < n; i++) order.push(i);
      for (const i of order) {
        const j = i < ref ? i + 1 : i - 1; // neighbour, one step closer to the reference
        let { m: link, info: li } = estimateLink(cv, feats[i], feats[j], W, H, matcher);
        if (!link) {
          const e = eccLink(cv, feats[i].gray, feats[j].gray, W, H);
          if (e.m && plausible(e.m, W, H)) {
            li = Object.assign({}, e.info, { features: li.inliers || 0 });
            link = e.m;
          }
        }
        if (!link) {
          T[i] = T[j].slice(); // treat as already aligned with its neighbour
          info[i] = Object.assign({ ok: false }, li);
        } else {
          T[i] = mul3(T[j], link);
          info[i] = Object.assign({ ok: true }, li);
        }
      }
    } finally {
      for (const f of feats) freeFeatures(f);
      detector.delete();
      matcher.delete();
    }
    return { T, info, ref };
  }

  function warp(cv, src, m, W, H) {
    const M = cv.matFromArray(2, 3, cv.CV_64F, [m[0], m[1], m[2], m[3], m[4], m[5]]);
    const dst = new cv.Mat();
    try {
      cv.warpAffine(src, dst, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_CONSTANT,
        new cv.Scalar(0, 0, 0, 255));
      return dst;
    } catch (e) {
      dst.delete();
      throw e;
    } finally {
      M.delete();
    }
  }

  /**
   * frames: [{ data: Uint8ClampedArray RGBA, width, height }], all W x H.
   * opts: { align = true, adjust = null, full = true, previewWidth = 0 }.
   * Returns { ref, zoom, report, full: [{data,width,height}] | null, preview: [...] | null }.
   */
  function alignFrames(cv, frames, opts) {
    const o = opts || {};
    if (!frames || !frames.length) throw new Error('no frames');
    const W = frames[0].width;
    const H = frames[0].height;
    for (const f of frames) {
      if (f.width !== W || f.height !== H) throw new Error('all frames must be ' + W + 'x' + H);
    }
    const doAlign = o.align !== false;
    const doFull = o.full !== false;
    const pw = Math.max(0, Math.round(Number(o.previewWidth) || 0));
    const ph = pw ? Math.round((pw * H) / W) : 0;
    const n = frames.length;

    let T, report, ref, zoom;
    if (doAlign && n > 1) {
      const c = chainAlignment(cv, frames, W, H);
      T = c.T; report = c.info; ref = c.ref;
      zoom = bestZoom(T, W, H);
    } else {
      T = frames.map(() => eye3());
      report = frames.map(() => ({ ok: true, skipped: true }));
      ref = (n - 1) >> 1;
      zoom = 1.0;
    }

    const Z = centerZoom(zoom, W, H);
    const adjust = Array.isArray(o.adjust) ? o.adjust : [];
    const full = doFull ? [] : null;
    const preview = pw ? [] : null;
    for (let i = 0; i < n; i++) {
      let src = null, warped = null, adjusted = null, small = null;
      try {
        src = frameToMat(cv, frames[i]);
        // Two steps, exactly like the host preview: first the aligned + zoomed frame (cropped
        // to the output), then the manual adjustment applied to that picture, black outside.
        warped = warp(cv, src, mul3(Z, T[i]), W, H);
        src.delete(); src = null;
        const A = adjustMatrix(i < adjust.length ? adjust[i] : null, W, H);
        if (!isIdentity(A)) {
          adjusted = warp(cv, warped, A, W, H);
          warped.delete();
          warped = adjusted;
          adjusted = null;
        }
        if (full) full.push(matToFrame(warped));
        if (preview) {
          small = new cv.Mat();
          cv.resize(warped, small, new cv.Size(pw, ph), 0, 0, cv.INTER_AREA);
          preview.push(matToFrame(small));
        }
      } finally {
        for (const x of [src, warped, adjusted, small]) if (x) x.delete();
      }
    }
    return { ref, zoom, report, full, preview };
  }

  const api = {
    alignFrames,
    chainAlignment,
    computeFeatures,
    freeFeatures,
    estimateLink,
    eccLink,
    estimateSimilarityRansac,
    fitSimilarity,
    bestZoom,
    insideAll,
    pointInPolygon,
    adjustMatrix,
    centerZoom,
    plausible,
    describe,
    errorMessage,
    mat3: { eye: eye3, mul: mul3, inv: inv3, apply: applyPoint, isIdentity },
    constants: {
      WORK_SCALE, ECC_SCALE, MIN_INLIERS, MAX_ROT_DEG, MIN_SCALE, MAX_SCALE, MAX_SHIFT_FRAC,
      MAX_ZOOM, RATIO, RANSAC_THRESH, RANSAC_MAX_ITERS, ORB_FEATURES, ORB_FAST_THRESHOLD,
    },
  };

  root.BulletAlign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
