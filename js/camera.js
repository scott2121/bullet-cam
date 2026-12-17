// Camera start-up, frame-accurate capture at a scheduled moment, and the tilt sensor.

import { createFakeStream } from './fakecam.js';

export async function startCamera(video, { fake = false, fakeView } = {}) {
  let stream;
  if (fake) {
    stream = createFakeStream(fakeView);
  } else {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        window.isSecureContext
          ? 'このブラウザはカメラに対応していません'
          : 'カメラを使うには https:// のURLで開く必要があります',
      );
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
      },
    });
    // Keep every phone at 1x so the views match (some browsers expose a zoom control).
    const track = stream.getVideoTracks()[0];
    const capsZoom = track.getCapabilities?.().zoom;
    if (capsZoom && capsZoom.min <= 1 && capsZoom.max >= 1) {
      track.applyConstraints({ advanced: [{ zoom: 1 }] }).catch(() => {});
    }
  }
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play();
  if (!video.videoWidth) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));
  return stream;
}

export function stopCamera(video) {
  const stream = video.srcObject;
  if (stream) for (const t of stream.getTracks()) t.stop();
  video.srcObject = null;
}

/**
 * Grabs the camera frame closest to `targetLocal` (a performance.now() time).
 * Resolves with { blob, errMs, width, height }, where errMs is how far the chosen
 * frame's timestamp is from the target (positive = late). errMs is null when the
 * browser gives no frame timestamps.
 */
// Timers longer than this indicate a bogus target; also keeps setTimeout below its 2^31 ms limit.
const MAX_WAIT_MS = 15000;
const waitFor = (targetLocal, extra = 0) => Math.min(MAX_WAIT_MS, Math.max(0, targetLocal - performance.now()) + extra);

/** Draws the current video frame into `canvas`, sized to the frame (it may rotate mid-countdown). */
function grab(video, canvas) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.getContext('2d').drawImage(video, 0, 0, w, h);
  return canvas;
}

export function captureAt(video, targetLocal) {
  const make = () => document.createElement('canvas');

  const finish = async (canvas, errMs) => {
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('画像の変換に失敗しました'))), 'image/jpeg', 0.92),
    );
    return { blob, errMs, width: canvas.width, height: canvas.height };
  };

  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) {
    // Older browsers: draw whatever is on screen at the target time.
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        finish(grab(video, make()), null).then(resolve, reject);
      }, waitFor(targetLocal));
    });
  }

  return new Promise((resolve, reject) => {
    let prev = null; // { canvas, t }
    let spare = make();
    let done = false;
    const startAt = targetLocal - 250;

    const frameTime = (now, meta) => {
      // captureTime (when the sensor took the frame) is the best timestamp; Chrome provides it for
      // local cameras. Otherwise fall back to presentation time. Guard against odd epochs.
      if (typeof meta?.captureTime === 'number' && Math.abs(meta.captureTime - now) < 1000) return meta.captureTime;
      if (typeof meta?.presentationTime === 'number' && Math.abs(meta.presentationTime - now) < 1000) return meta.presentationTime;
      return now;
    };

    const settle = (entry) => {
      if (done) return;
      done = true;
      clearTimeout(watchdog);
      finish(entry.canvas, Math.round(entry.t - targetLocal)).then(resolve, reject);
    };

    const onFrame = (now, meta) => {
      if (done) return;
      const t = frameTime(now, meta);
      if (t < startAt) {
        video.requestVideoFrameCallback(onFrame);
        return;
      }
      const canvas = grab(video, spare);
      const cur = { canvas, t };
      if (t >= targetLocal) {
        // First frame at/after the target: keep whichever neighbour is closer.
        settle(prev && targetLocal - prev.t < t - targetLocal ? prev : cur);
        return;
      }
      spare = prev ? prev.canvas : make();
      prev = cur;
      video.requestVideoFrameCallback(onFrame);
    };

    // If frames stop arriving (tab hidden, camera stalled) take what we have.
    const watchdog = setTimeout(() => {
      if (done) return;
      if (prev) return settle(prev);
      settle({ canvas: grab(video, make()), t: performance.now() });
    }, waitFor(targetLocal, 800));

    video.requestVideoFrameCallback(onFrame);
  });
}

// ---------- tilt (level) ----------

/** iOS needs a permission prompt from a user gesture before motion sensors work. */
export async function requestMotionPermission() {
  const DOE = window.DeviceOrientationEvent;
  if (DOE && typeof DOE.requestPermission === 'function') {
    try {
      return (await DOE.requestPermission()) === 'granted';
    } catch {
      return false;
    }
  }
  return !!DOE;
}

/**
 * Calls onTilt({ roll, pitch }) in degrees.
 * roll: rotation of the phone about the camera axis (positive = clockwise as the user sees the screen).
 * pitch: positive when the camera points down.
 */
export function watchTilt(onTilt) {
  const handler = (e) => {
    if (e.beta === null || e.gamma === null) return;
    const b = (e.beta * Math.PI) / 180;
    const g = (e.gamma * Math.PI) / 180;
    // "Up" expressed in device coordinates (x right, y up the screen, z out of the screen).
    const ux = -Math.sin(g) * Math.cos(b);
    const uy = Math.sin(b);
    const uz = Math.cos(g) * Math.cos(b);
    const roll = (-Math.atan2(ux, uy) * 180) / Math.PI;
    const pitch = (Math.atan2(uz, Math.hypot(ux, uy)) * 180) / Math.PI;
    onTilt({ roll, pitch });
  };
  window.addEventListener('deviceorientation', handler);
  return () => window.removeEventListener('deviceorientation', handler);
}
