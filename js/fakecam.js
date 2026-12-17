// Virtual camera for trying the app without several phones (open with ?fake=1).
// Renders a small 3D scene seen from a point on an arc around the subject; the
// viewpoint follows this device's slot, so N browser tabs behave like N phones
// standing in a row. A ball bounces on the server clock, so a well-synchronized
// shot shows it at the same height in every frame.

const W = 720;
const H = 1280;
const DEG = Math.PI / 180;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};

function camera(angle, t) {
  const R = 2.2;
  // Slow hand shake so the alignment step has something to correct.
  const shake = [Math.sin(t / 900) * 0.03, Math.sin(t / 1300 + 1) * 0.025, Math.sin(t / 1100 + 2) * 0.02];
  const pos = [R * Math.sin(angle) + shake[0], 1.15 + shake[1], -R * Math.cos(angle)];
  const target = [shake[2], 0.75, 0];
  const f = norm(sub(target, pos));
  let r = norm(cross([0, 1, 0], f));
  let u = cross(f, r);
  const roll = Math.sin(t / 1700) * 1.2 * DEG;
  const [cr, sr] = [Math.cos(roll), Math.sin(roll)];
  [r, u] = [
    [r[0] * cr + u[0] * sr, r[1] * cr + u[1] * sr, r[2] * cr + u[2] * sr],
    [u[0] * cr - r[0] * sr, u[1] * cr - r[1] * sr, u[2] * cr - r[2] * sr],
  ];
  const focal = 1.0 * H;
  const project = (p) => {
    const d = sub(p, pos);
    const z = dot(d, f);
    if (z <= 0.05) return null;
    return [W / 2 + (focal * dot(d, r)) / z, H / 2 - (focal * dot(d, u)) / z, z];
  };
  return { project, pos };
}

function box(cx, cz, w, h, d, y0 = 0) {
  const [x0, x1, z0, z1, y1] = [cx - w / 2, cx + w / 2, cz - d / 2, cz + d / 2, y0 + h];
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  return [
    [v[0], v[1], v[2], v[3]], [v[5], v[4], v[7], v[6]],
    [v[4], v[0], v[3], v[7]], [v[1], v[5], v[6], v[2]],
    [v[3], v[2], v[6], v[7]],
  ];
}


const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const center = (q) => q.reduce((acc, p) => [acc[0] + p[0] / q.length, acc[1] + p[1] / q.length, acc[2] + p[2] / q.length], [0, 0, 0]);

/** Splits a quad into nu x nv tiles with varied shades: real-world-like texture for feature matching. */
function tiles(q, nu, nv, hue, boxCenter, seed) {
  const out = [];
  const normal = sub(center(q), boxCenter);
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const at = (u, v) => lerp3(lerp3(q[0], q[1], u), lerp3(q[3], q[2], u), v);
      const t = [at(i / nu, j / nv), at((i + 1) / nu, j / nv), at((i + 1) / nu, (j + 1) / nv), at(i / nu, (j + 1) / nv)];
      const k = (i * 7 + j * 13 + seed * 5) % 9;
      out.push({ q: t, color: `hsl(${(hue + k * 9) % 360} ${45 + k * 5}% ${32 + ((k * 37) % 40)}%)`, normal });
    }
  }
  return out;
}

// Static scene: subject (a stack of boxes) at the origin, pillars and a wall behind.
const SCENE = [];
box(0, 0, 0.45, 0.9, 0.45).forEach((q, i) => SCENE.push(...tiles(q, 4, 8, [12, 210, 40, 190, 100][i], [0, 0.45, 0], i)));
box(0, 0, 0.25, 0.3, 0.25, 0.9).forEach((q, i) => SCENE.push(...tiles(q, 3, 3, [280, 30, 160, 330, 60][i], [0, 1.05, 0], i + 3)));
for (let k = -4; k <= 4; k++) {
  box(k * 0.9, 2.6 + (k % 2) * 0.4, 0.18, 2.2, 0.18).forEach((q) => SCENE.push({ q, color: k % 2 ? '#8d99ae' : '#5c677d' }));
}
for (let k = -6; k <= 6; k++) {
  // Wall tiles with varied colours = lots of texture for feature matching.
  for (let j = 0; j < 4; j++) {
    const x = k * 0.6;
    const y = j * 0.6;
    const hue = (k * 47 + j * 83 + 360) % 360;
    SCENE.push({ q: [[x, y, 4], [x + 0.58, y, 4], [x + 0.58, y + 0.58, 4], [x, y + 0.58, 4]], color: `hsl(${hue} 55% 55%)` });
  }
}

export function createFakeStream(getView) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  function draw() {
    const v = getView?.() ?? {};
    const count = Math.max(1, v.count ?? 1);
    const slot = Math.min(count, Math.max(1, v.slot ?? 1));
    const angle = (slot - 1 - (count - 1) / 2) * 7 * DEG; // 7° between neighbours
    const now = v.serverNow ? v.serverNow() : performance.now();
    const cam = camera(angle, performance.now());
    const proj = cam.project;

    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#dfe7ef');
    sky.addColorStop(1, '#b7c4cf');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);

    // Floor grid
    ctx.strokeStyle = 'rgba(40,50,60,.35)';
    ctx.lineWidth = 2;
    for (let k = -8; k <= 8; k++) {
      for (const [a, b] of [[[k * 0.5, 0, -3], [k * 0.5, 0, 4]], [[-4, 0, k * 0.5], [4, 0, k * 0.5]]]) {
        const pa = proj(a);
        const pb = proj(b);
        if (!pa || !pb) continue;
        ctx.beginPath();
        ctx.moveTo(pa[0], pa[1]);
        ctx.lineTo(pb[0], pb[1]);
        ctx.stroke();
      }
    }

    // Bouncing ball on the server clock (period 1.2 s)
    const phase = ((now % 1200) + 1200) % 1200 / 1200;
    const ballY = 1.0 + Math.abs(Math.sin(phase * Math.PI)) * 0.55;
    const ball = { q: null, center: [0.42, ballY, -0.1], color: '#d62828' };

    const faces = SCENE.map((f) => {
      // Back-face culling for the subject's tiles (their outward normal is known).
      if (f.normal && dot(f.normal, sub(cam.pos, center(f.q))) <= 0) return null;
      const pts = f.q.map(proj);
      if (pts.some((p) => !p)) return null;
      return { pts, color: f.color, z: pts.reduce((s, p) => s + p[2], 0) / pts.length };
    }).filter(Boolean);
    const pb = proj(ball.center);
    if (pb) faces.push({ ball: true, p: pb, z: pb[2], color: ball.color });
    faces.sort((a, b) => b.z - a.z);
    for (const f of faces) {
      if (f.ball) {
        ctx.fillStyle = f.color;
        ctx.beginPath();
        ctx.arc(f.p[0], f.p[1], (0.09 * 1.0 * H) / f.p[2], 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.fillStyle = f.color;
      ctx.strokeStyle = 'rgba(0,0,0,.25)';
      ctx.beginPath();
      f.pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Server clock readout (proves synchronisation in the output video).
    // Kept near the middle so it survives the alignment crop.
    const label = `${slot}/${count}  t=${Math.floor(now % 100000).toString().padStart(5, '0')}`;
    ctx.font = 'bold 34px ui-monospace, Menlo, monospace';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(0,0,0,.6)';
    ctx.fillRect(W / 2 - tw / 2 - 14, H * 0.24 - 40, tw + 28, 56);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, W / 2 - tw / 2, H * 0.24);
  }

  // Draw on a timer rather than requestAnimationFrame so background tabs keep producing frames.
  draw();
  const timer = setInterval(draw, 1000 / 30);
  const stream = canvas.captureStream(30);
  const track = stream.getVideoTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => {
    clearInterval(timer);
    stop();
  };
  return stream;
}
