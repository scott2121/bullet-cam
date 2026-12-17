import { Clock } from './clock.js';
import { captureAt, requestMotionPermission, startCamera, watchTilt } from './camera.js';
import { MODE_LABELS, PreviewPlayer } from './preview.js';
import { GuestNet, newSecret } from './net.js';
import { hostAuthText, hostPeerId, joinProof, newHostKey, randomToken, verifyHost } from './auth.js';
import { deleteHost, holdHostLock, loadHost, pruneHosts, saveHost } from './host-store.js';

const $ = (id) => document.getElementById(id);

// ?fake=1 swaps the real camera for a virtual one (for trying it on one computer).
const params = new URLSearchParams(location.search);
if (params.has('fake')) sessionStorage.setItem('bc_fake', params.get('fake') === '1' ? '1' : '0');
const FAKE = sessionStorage.getItem('bc_fake') === '1';
// ?seat=N separates identities when several copies run in one tab (the lab.html demo uses iframes).
const SEAT = /^\d{1,2}$/.test(params.get('seat') ?? '') ? params.get('seat') : '';
const GUEST_SEAT = SEAT !== '' && SEAT !== '0';
const IS_LOCALHOST = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
function inLab() {
  try {
    return window.parent !== window && window.parent.location.origin === location.origin && window.parent.location.pathname.endsWith('/lab.html');
  } catch {
    return false;
  }
}
const LAB = FAKE && inLab();
// ?net=local: talk over a BroadcastChannel inside this browser instead of WebRTC (lab demo only).
const LOCAL_NET = params.get('net') === 'local' && (LAB || IS_LOCALHOST);

/** Gives up looking for a host that has been gone this long. */
const SEARCH_GIVE_UP_MS = 3 * 60 * 1000;
/** The host stops accepting photos this long after the shot (room-host.js UPLOAD_GRACE_MS, minus a margin). */
const UPLOAD_DEADLINE_MS = 19_000;

const app = {
  secret: null,
  tag: null,
  pid: null,
  token: null,
  isHost: false,
  room: null, // HostRoom (host only)
  net: null, // GuestNet (guests only)
  linkOpen: false, // host: always; guest: connected AND the host proved itself AND welcomed us
  everConnected: false,
  offlineSince: 0,
  clock: new Clock(),
  state: null,
  cameraReady: false,
  cameraMuted: false,
  cameraStarting: false,
  wantsCamera: true,
  prevShooter: null,
  capturing: null, // shotId currently being captured on this phone
  outcome: null, // { shotId, text }: what happened to this phone's photo
  lastShotId: null,
  handledShots: new Set(),
  pendingSkips: new Set(), // guest: skips to send once the link is back
  askVideo: false,
  camFailed: false,
  lastVideoUrl: null, // host: video shown in the panel
  guestVideoUrl: null, // guest: last video shown in the result overlay
  guestVideoKey: null,
  ended: false,
};

if (LAB) window.__app = app; // lab only: lets lab.html and tests look inside

// ---------- small UI helpers ----------

let toastTimer;
function toast(text, ms = 3000) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function show(screenId) {
  for (const id of ['home', 'join', 'room']) $(id).hidden = id !== screenId;
}

const CIRCLED = '⓪①②③④⑤⑥⑦⑧⑨⑩⑪⑫';
const circled = (n) => (Number.isInteger(n) && n >= 0 && n < CIRCLED.length ? CIRCLED[n] : String(Number(n) || ''));

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const seatSuffix = SEAT ? `_seat${SEAT}` : '';
const hostRecordId = (secret) => `${secret}${seatSuffix}`;
const credsKey = (secret) => `bc_guest_${secret}${seatSuffix}`;
function loadCreds(secret) {
  try {
    const c = JSON.parse(sessionStorage.getItem(credsKey(secret)) ?? 'null');
    return c && typeof c === 'object' ? c : null;
  } catch {
    return null;
  }
}
const saveCreds = (secret, creds) => sessionStorage.setItem(credsKey(secret), JSON.stringify(creds));

// Keep the screen on while in a room.
let wakeLock = null;
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {
    /* not supported / denied */
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !app.secret) return;
  keepAwake();
  // The camera preview can come back paused after the phone was in the background.
  const video = $('video');
  if (app.cameraReady && video.paused) video.play().catch(() => {});
  // After the screen was off the clock offset may be stale: measure again.
  app.clock.reset();
  if (app.linkOpen) app.clock.burst(send, 8, 60);
});

function qrDataUrl(text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createDataURL(6, 2);
}

// ---------- routing ----------
// The room lives in the URL fragment (#r=<secret>&k=<host key fingerprint>), which browsers
// never send to any web server.

function parseHash() {
  const h = location.hash;
  return {
    secret: /(?:^#|&)r=([A-Za-z0-9]{16,40})(?:&|$)/.exec(h)?.[1] ?? null,
    tag: /(?:^#|&)k=([A-Za-z0-9_-]{22})(?:&|$)/.exec(h)?.[1] ?? null,
  };
}

async function route() {
  const { secret, tag } = parseHash();
  if (!secret) {
    if (LAB && params.get('labhost') === '1') {
      createRoom({ name: 'ホスト', shooter: true });
      return;
    }
    show('home');
    return;
  }
  if (!tag) {
    show('home');
    toast('招待リンクが正しくありません。QRコードを読み取り直してください', 6000);
    return;
  }
  app.secret = secret;
  app.tag = tag;
  $('joinCode').textContent = secret.slice(0, 6);
  // This device created the room: carry on as its host (also after closing and reopening the link).
  const rec = GUEST_SEAT ? null : await loadHost(hostRecordId(secret));
  if (rec && rec.tag === tag) {
    enterAsHost(rec);
    return;
  }
  const creds = loadCreds(secret);
  if (creds) {
    app.wantsCamera = creds.shooter !== false;
    enterAsGuest(creds);
  } else {
    show('join');
    if (FAKE && params.get('autojoin') === '1') {
      $('guestName').value = SEAT ? `カメラ${SEAT}` : '';
      $('joinRoom').click();
    }
  }
}

async function createRoom({ name, shooter, motion }) {
  if (!window.isSecureContext || !crypto.subtle) {
    toast('このページは https:// で開いてください', 6000);
    return;
  }
  keepAwake();
  $('createRoom').disabled = true;
  try {
    pruneHosts();
    const secret = newSecret();
    const { keyPair, pubRaw, tag } = await newHostKey();
    const record = { id: hostRecordId(secret), secret, tag, keyPair, pubRaw };
    const saved = await saveHost(record);
    if (!saved) {
      setTimeout(
        () => toast('このブラウザではルームを保存できません。撮影が終わるまでこのページを閉じたり再読み込みしたりしないでください', 9000),
        1500,
      );
    }
    history.pushState(null, '', `${location.pathname}${location.search}#r=${secret}&k=${tag}`);
    app.secret = secret;
    app.tag = tag;
    app.wantsCamera = shooter;
    await enterAsHost(record, { name, shooter, motion });
  } catch (err) {
    toast(`ルームを作成できませんでした: ${err.message}`, 6000);
  } finally {
    $('createRoom').disabled = false;
  }
}

$('createRoom').addEventListener('click', () => {
  const shooter = $('hostShoots').checked;
  // Sensor permission must be requested synchronously inside the tap on iOS.
  const motion = shooter ? requestMotionPermission() : Promise.resolve(false);
  createRoom({ name: $('hostName').value, shooter, motion });
});

$('joinRoom').addEventListener('click', () => {
  const motion = requestMotionPermission();
  keepAwake();
  $('joinError').hidden = true;
  app.wantsCamera = true;
  enterAsGuest({ name: $('guestName').value, shooter: true }, { motion });
});

window.addEventListener('hashchange', () => location.reload());

// ---------- entering a room ----------

async function enterAsHost(record, { name, shooter = true, motion } = {}) {
  app.isHost = true;
  $('roomCodeLabel').textContent = record.secret.slice(0, 6);
  show('room');
  keepAwake();
  app.clock.setReference(); // the host's clock is the room's clock
  renderSync();
  // Two tabs hosting the same room would fight over its network id.
  if (!(await holdHostLock(record.id))) {
    endRoom('別のタブで開いています', 'このルームは、このブラウザの別のタブでホストとして開かれています。そちらのタブを使ってください。');
    return;
  }
  try {
    const { HostRoom } = await import('./room-host.js');
    app.room = await HostRoom.create({
      record,
      hostName: name,
      hostShoots: shooter,
      local: LOCAL_NET,
      onLocal: onMessage,
      persist: (data) => saveHost(data),
      onNetStatus: (state, detail) => {
        $('connChip').classList.toggle('on', state === 'open');
        $('connChip').title = state === 'open' ? '参加を受け付けています' : (detail ?? '接続サーバーに接続中…');
        if (state === 'error') toast(`接続できません: ${detail}`, 6000);
      },
    });
  } catch (err) {
    endRoom('ルームを開けませんでした', err.message, { retry: true });
    return;
  }
  app.pid = app.room.hostPid;
  app.linkOpen = true;
  app.wantsCamera = app.room.participants.get(app.pid).shooter;
  startSensors(motion);
  if (app.wantsCamera) startCam();
  else showCamMsg('このスマホは撮影に参加しません', false);
  app.room.queueState();
}

/** Per-connection handshake: the host must prove it holds the key whose fingerprint is in the link. */
const auth = { gen: 0, nonce: null, checking: false, trusted: false, queue: [], conn: 0, timer: 0 };
const AUTH_WAIT_MS = 8000; // the host answers a hello with its proof within this

async function enterAsGuest(creds, { motion } = {}) {
  app.isHost = false;
  const secret = app.secret;
  const tag = app.tag;
  $('roomCodeLabel').textContent = secret.slice(0, 6);
  show('room');
  keepAwake();
  setGuestStatus('ホストに接続しています…');
  if (!window.isSecureContext || !crypto.subtle) {
    endRoom('接続できませんでした', 'このページは https:// で開いてください');
    return;
  }
  const peerId = await hostPeerId(secret);
  const net = new GuestNet({ peerId, channelName: `bulletcam-local-${peerId}`, local: LOCAL_NET });
  app.net = net;
  app.offlineSince = performance.now();

  net.on('status', async (state, detail) => {
    if (app.ended) return;
    $('connChip').classList.toggle('on', false);
    if (state === 'open') {
      // Introduce ourselves; the host answers with its proof first.
      const gen = ++auth.gen;
      auth.nonce = randomToken();
      auth.checking = false;
      auth.trusted = false;
      auth.queue = [];
      auth.conn = net.connGen;
      // Nothing about us (who we are, our token) goes out before the host has proven itself.
      const proof = await joinProof(secret, net.myId, auth.nonce);
      if (gen !== auth.gen) return;
      net.send({ t: 'hello', nonce: auth.nonce, proof });
      clearTimeout(auth.timer);
      auth.timer = setTimeout(() => {
        if (gen === auth.gen && !auth.trusted) net.redial(); // silent or fake host: try again
      }, AUTH_WAIT_MS);
      return;
    }
    auth.gen++;
    auth.trusted = false;
    clearTimeout(auth.timer);
    if (app.linkOpen) app.offlineSince = performance.now();
    app.linkOpen = false;
    failPendingAcks();
    if (state === 'searching') setGuestStatus('ホストを探しています…（ホストの画面が開いたままか確認してください）');
    else if (state === 'connecting') setGuestStatus(detail ?? (app.everConnected ? '再接続しています…' : 'ホストに接続しています…'));
    else setGuestStatus(detail ?? 'ホストとの接続が切れました。再接続しています…');
  });

  net.on('data', (msg) => {
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    if (auth.trusted) return onMessage(msg);
    if (msg.t === 'auth' && !auth.checking) {
      auth.checking = true;
      const gen = auth.gen;
      verifyHost(tag, msg.pub, msg.sig, hostAuthText(secret, auth.nonce, net.myId)).then((ok) => {
        if (gen !== auth.gen) return;
        auth.checking = false;
        if (!ok) {
          console.warn('the other side could not prove it is the host');
          setGuestStatus('ホストを確認できませんでした。再接続しています…');
          net.redial();
          return;
        }
        auth.trusted = true;
        clearTimeout(auth.timer);
        net.trust(auth.conn);
        const c = loadCreds(secret) ?? creds;
        net.send({ t: 'ident', pid: c.pid, token: c.token, name: c.name });
        const queued = auth.queue;
        auth.queue = [];
        queued.forEach(onMessage);
      });
    } else if (auth.checking && auth.queue.length < 20) {
      auth.queue.push(msg); // arrived right behind the proof
    }
  });

  net.connect().catch((err) => endRoom('接続できませんでした', err.message, { retry: true }));
  setInterval(() => {
    if (app.ended) return;
    if (app.linkOpen) app.clock.burst(send, 3, 120);
    else if (performance.now() - app.offlineSince > SEARCH_GIVE_UP_MS) {
      endRoom(
        'ホストが見つかりません',
        app.everConnected
          ? 'ホストの画面が閉じられたか、通信が途切れたままです。ホストに確認してから、もう一度お試しください。'
          : 'ホストのスマホでルームの画面が開いているか確認してから、もう一度お試しください。',
        { retry: true },
      );
    }
    renderSync();
  }, 5000);
  startSensors(motion);
  if (app.wantsCamera) startCam();
}

/** Sends a message to the room: straight into HostRoom on the host, over the network on guests. */
function send(msg) {
  if (app.room) {
    app.room.fromHostUi(msg);
    return true;
  }
  if (!app.linkOpen || !app.net?.send(msg)) {
    if (msg.t !== 'ping' && msg.t !== 'status' && msg.t !== 'skip') toast('ホストに接続していません。再接続をお待ちください');
    return false;
  }
  return true;
}

function startSensors(motion) {
  const onMotion = (ok) => {
    if (ok) startLevel();
    else if (typeof window.DeviceOrientationEvent?.requestPermission === 'function' && navigator.maxTouchPoints > 0) $('levelBtn').hidden = false;
  };
  if (motion) motion.then(onMotion);
  else requestMotionPermission().then(onMotion).catch(() => {});
}

/** A phone held sideways gives a picture that does not match the others (the video is portrait). */
function isLandscape() {
  const v = $('video');
  // Only a hand-held touch device turned sideways; a laptop webcam is always landscape and fine.
  const handheld = matchMedia('(pointer: coarse)').matches;
  const sideways = (screen.orientation?.type ?? '').startsWith('landscape') || matchMedia('(orientation: landscape)').matches;
  return !FAKE && handheld && sideways && v.videoWidth > v.videoHeight;
}

function sendStatus() {
  const v = $('video');
  const landscape = app.cameraReady && isLandscape();
  $('orientWarn').hidden = !landscape;
  const ready = app.cameraReady && !app.cameraMuted && !landscape;
  send({ t: 'status', ready, camera: app.cameraReady ? { w: v.videoWidth, h: v.videoHeight } : null });
}

function showCamMsg(text, withButton) {
  $('camMsg').hidden = false;
  $('camMsgText').textContent = text;
  $('startCam').hidden = !withButton;
}

async function startCam() {
  if (app.cameraStarting || app.cameraReady) return;
  app.cameraStarting = true;
  app.camFailed = false;
  $('camMsg').hidden = true;
  try {
    await startCamera($('video'), {
      fake: FAKE,
      fakeView: () => {
        const me = app.state?.participants.find((p) => p.pid === app.pid);
        return { slot: me?.slot ?? 1, count: app.state?.shooterCount ?? 1, serverNow: () => app.clock.serverNow() };
      },
    });
    app.cameraReady = true;
    app.cameraMuted = false;
    sendStatus();
    const video = $('video');
    const track = video.srcObject?.getVideoTracks()[0];
    track?.addEventListener('ended', () => {
      app.cameraReady = false;
      sendStatus();
      showCamMsg('カメラが停止しました', true);
    });
    // iOS pauses ("mutes") the camera during calls, Control Center, etc.: not ready meanwhile.
    track?.addEventListener('mute', () => {
      app.cameraMuted = true;
      sendStatus();
    });
    track?.addEventListener('unmute', () => {
      app.cameraMuted = false;
      if (video.paused) video.play().catch(() => {});
      sendStatus();
    });
    video.addEventListener('resize', sendStatus);
  } catch (err) {
    app.camFailed = true;
    const denied = err?.name === 'NotAllowedError';
    showCamMsg(denied ? 'カメラの使用が許可されていません。ブラウザの設定で許可してから、もう一度お試しください。' : `カメラを起動できませんでした: ${err.message ?? err}`, true);
  } finally {
    app.cameraStarting = false;
  }
}
$('startCam').addEventListener('click', () => {
  requestMotionPermission().then((ok) => ok && startLevel());
  startCam();
});
$('levelBtn').addEventListener('click', () => {
  requestMotionPermission().then((ok) => {
    if (ok) {
      $('levelBtn').hidden = true;
      startLevel();
    } else {
      toast('傾きセンサーが許可されませんでした');
    }
  });
});

let levelStarted = false;
function startLevel() {
  if (levelStarted) return;
  levelStarted = true;
  let last = 0;
  watchTilt(({ roll, pitch }) => {
    const now = performance.now();
    if (now - last < 66) return;
    last = now;
    $('level').hidden = false;
    // Rotate the line against the phone's roll so it stays parallel to the real horizon.
    $('levelLine').style.transform = `rotate(${-roll}deg)`;
    const levelOk = Math.abs(roll) < 2;
    const pitchOk = Math.abs(pitch) < 8;
    $('level').classList.toggle('ok', levelOk && pitchOk);
    $('levelText').textContent = !levelOk
      ? `傾き ${Math.abs(roll).toFixed(0)}°`
      : !pitchOk
        ? pitch > 0 ? 'カメラが下向き' : 'カメラが上向き'
        : '水平OK';
  });
}

function endRoom(title, text, { retry = false } = {}) {
  app.ended = true;
  app.linkOpen = false;
  app.net?.destroy();
  const v = $('video');
  for (const t of v.srcObject?.getTracks() ?? []) t.stop();
  $('endedTitle').textContent = title;
  $('endedText').textContent = text ?? '';
  $('retry').hidden = !retry;
  $('ended').hidden = false;
  show('room');
}
$('retry').addEventListener('click', () => location.reload());

// ---------- messages ----------

function onMessage(msg) {
  switch (msg.t) {
    case 'welcome': {
      if (app.isHost || typeof msg.pid !== 'string' || typeof msg.token !== 'string') return;
      app.pid = msg.pid;
      app.token = msg.token;
      app.linkOpen = true;
      app.everConnected = true;
      $('connChip').classList.add('on');
      const prev = loadCreds(app.secret) ?? {};
      saveCreds(app.secret, { ...prev, pid: msg.pid, token: msg.token });
      app.clock.reset(); // a new path to the host: measure again
      app.clock.burst(send, 8, 60);
      sendStatus();
      app.askVideo = true; // the next state says whether there is a video we missed
      // A skip that could not be sent while the link was down.
      for (const shotId of app.pendingSkips) send({ t: 'skip', shotId });
      app.pendingSkips.clear();
      break;
    }
    case 'pong':
      app.clock.onPong(msg);
      renderSync();
      break;
    case 'state': {
      const state = app.isHost ? msg : cleanState(msg);
      if (!state) return;
      app.state = state;
      renderState();
      if (!app.isHost) askForVideo(state);
      break;
    }
    case 'busy':
      // Many people joined at once: the host asks us to come back in a moment.
      setGuestStatus('参加が混み合っています。少し待って自動でやり直します…');
      app.net?.slowDown();
      break;
    case 'shoot':
      if (typeof msg.shotId !== 'string' || !Number.isFinite(msg.at) || !Array.isArray(msg.expected)) return;
      onShoot(msg);
      break;
    case 'frameAck':
      frameAcks.get(msg.shotId)?.(msg);
      break;
    case 'video':
      onVideoData(msg);
      break;
    case 'error':
      toast(String(msg.message ?? 'エラーが発生しました').slice(0, 200));
      break;
    case 'expired':
      if (!app.isHost) endRoom('ルームが終了しました', 'ホストがルームを終了しました。');
      break;
    case 'full':
      sessionStorage.removeItem(credsKey(app.secret));
      endRoom('参加できませんでした', String(msg.message ?? '').slice(0, 200), { retry: true });
      break;
    case 'removed':
      sessionStorage.removeItem(credsKey(app.secret));
      endRoom('ルームから外れました', 'ホストがあなたを参加者から外したか、ルームが作り直されました。もう一度QRコードから参加してください。');
      break;
  }
}

/** A guest checks the room state before showing it (only the verified host can send it, but be strict anyway). */
function cleanState(msg) {
  if (!Array.isArray(msg.participants) || msg.participants.length > 20) return null;
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const participants = msg.participants.map((p) => ({
    pid: str(p?.pid, 32),
    name: str(p?.name, 40),
    isHost: p?.isHost === true,
    shooter: p?.shooter === true,
    connected: p?.connected === true,
    ready: p?.ready === true,
    landscape: p?.landscape === true,
    slot: Number.isInteger(p?.slot) && p.slot >= 1 && p.slot <= 20 ? p.slot : null,
  }));
  const s = msg.shot;
  const STATUSES = ['capturing', 'processing', 'prepared', 'rendering', 'done', 'error'];
  const shot =
    s && typeof s === 'object' && typeof s.shotId === 'string' && STATUSES.includes(s.status)
      ? {
          shotId: s.shotId.slice(0, 32),
          status: s.status,
          error: null,
          received: Array.isArray(s.received)
            ? s.received.slice(0, 20).map((r) => ({ pid: str(r?.pid, 32), ok: r?.ok === true, skipped: r?.skipped === true }))
            : [],
          video: s.video && Number.isInteger(s.video.gen) ? { gen: s.video.gen } : null,
        }
      : null;
  return {
    t: 'state',
    caps: {},
    participants,
    shooterCount: Number.isInteger(msg.shooterCount) ? Math.min(20, Math.max(0, msg.shooterCount)) : participants.filter((p) => p.shooter).length,
    shot,
  };
}

function renderSync() {
  const u = app.clock.uncertaintyMs;
  $('syncChip').textContent = u === null ? '同期中…' : `同期 ±${Math.max(1, Math.round(u))}ms`;
  $('syncChip').classList.toggle('bad', u !== null && u > 50);
}

// ---------- shooting ----------

/** A frame further than this from the agreed moment would break the frozen-time effect: skip it. */
const MAX_CAPTURE_ERROR_MS = 300;

function setOutcome(shotId, text) {
  app.outcome = { shotId, text };
  setGuestStatus(text);
}

async function onShoot({ shotId, at, expected }) {
  // The same shot can be announced twice (broadcast + catch-up after a reconnect).
  if (app.handledShots.has(shotId)) return;
  app.handledShots.add(shotId);
  app.lastShotId = shotId;
  const mine = expected.includes(app.pid);
  $('result').hidden = true; // the previous video must not cover the viewfinder
  $('resultVideo').pause();
  if (mine) app.capturing = shotId;
  const skip = (text) => {
    setOutcome(shotId, text);
    // So the host does not wait for this phone (sent again after reconnecting if the link is down).
    if (!send({ t: 'skip', shotId })) app.pendingSkips.add(shotId);
  };
  try {
    // Re-measure the clock right before the shot if there is time.
    if (!app.clock.synced || at - app.clock.serverNow() > 900) await app.clock.burst(send, 5, 40);
    if (!app.clock.synced) {
      if (mine) skip('時刻を合わせられなかったため、今回は撮影できません');
      return;
    }
    runCountdown(at);
    if (!mine) return;
    const track = $('video').srcObject?.getVideoTracks()[0];
    if (!app.cameraReady || app.cameraMuted || track?.muted) {
      skip('カメラが止まっていたため、今回は撮影されませんでした');
      return;
    }
    if (isLandscape()) {
      skip('スマホが横向きだったため、今回は撮影されませんでした');
      return;
    }
    const target = app.clock.toLocal(at);
    if (performance.now() - target > MAX_CAPTURE_ERROR_MS) {
      skip('撮影の合図に間に合いませんでした（通信の遅れ）');
      return;
    }
    setOutcome(shotId, '撮影します。スマホを動かさないで！');
    const shot = await captureAt($('video'), target);
    flash();
    if (shot.errMs !== null && Math.abs(shot.errMs) > MAX_CAPTURE_ERROR_MS) {
      skip(`撮影タイミングが ${shot.errMs}ms ずれたため、この写真は使いません`);
      return;
    }
    setOutcome(shotId, '写真を送信中…');
    await upload(shotId, at, shot);
    setOutcome(shotId, app.isHost ? '' : '送信完了！ ホストが動画を作るのを待っています');
    if (shot.errMs !== null && Math.abs(shot.errMs) > 50) toast(`撮影タイミングが ${shot.errMs}ms ずれました`);
  } catch (err) {
    setOutcome(shotId, `送信できませんでした: ${err.message}`);
  } finally {
    if (app.capturing === shotId) app.capturing = null;
  }
}

const frameAcks = new Map(); // shotId -> resolver

/** The link dropped: an ack can no longer arrive on it, so retry as soon as we are back. */
function failPendingAcks() {
  for (const resolve of frameAcks.values()) resolve(null);
  frameAcks.clear();
}

/** Sends the photo to the host and waits for its receipt; retries over reconnects until the host's deadline. */
async function upload(shotId, at, { blob, errMs }) {
  const jpeg = await blob.arrayBuffer();
  // Worked out now, while the clock is in sync (a reconnect resets it for a moment).
  const deadlineLocal = app.clock.toLocal(at + UPLOAD_DEADLINE_MS);
  const deadline = () => deadlineLocal;
  // Rough time to transfer the photo on a slow link, plus the host checking it.
  const ackWaitMs = 8000 + jpeg.byteLength / 200;
  while (performance.now() < deadline()) {
    if (!app.isHost && !app.linkOpen) {
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    const ack = new Promise((resolve) => {
      frameAcks.get(shotId)?.(null);
      frameAcks.set(shotId, resolve);
      setTimeout(() => resolve(null), Math.min(ackWaitMs, Math.max(500, deadline() - performance.now())));
    });
    if (!send({ t: 'frame', shotId, errMs, jpeg })) {
      frameAcks.delete(shotId);
      await new Promise((r) => setTimeout(r, 300));
      continue;
    }
    const res = await ack;
    if (frameAcks.get(shotId)) frameAcks.delete(shotId);
    if (res?.ok) return;
    if (res && !res.ok) throw new Error(String(res.error ?? '').slice(0, 200));
  }
  throw new Error('ホストに届きませんでした');
}

let countdownRaf = 0;
function runCountdown(at) {
  cancelAnimationFrame(countdownRaf);
  const el = $('countdown');
  el.hidden = false;
  const tick = () => {
    const left = at - app.clock.serverNow();
    if (left <= 0) {
      el.textContent = '📸';
      setTimeout(() => (el.hidden = true), 500);
      return;
    }
    el.textContent = String(Math.ceil(left / 1000));
    countdownRaf = requestAnimationFrame(tick);
  };
  tick();
}

function flash() {
  const el = $('flash');
  el.classList.remove('go');
  void el.offsetWidth;
  el.classList.add('go');
  navigator.vibrate?.(40);
}

function setGuestStatus(text) {
  $('guestStatus').textContent = text;
  $('guestStatus').hidden = !text;
}

// ---------- state rendering ----------

function renderState() {
  const s = app.state;
  const me = s.participants.find((p) => p.pid === app.pid);
  $('room').classList.toggle('is-host', app.isHost);

  // Follow the server's idea of whether this phone shoots (the host can switch it).
  if (me) {
    const creds = !app.isHost && loadCreds(app.secret);
    if (creds && creds.shooter !== me.shooter) saveCreds(app.secret, { ...creds, shooter: me.shooter });
    app.wantsCamera = me.shooter;
    if (me.shooter && !app.cameraReady && !app.cameraStarting && !app.ended) {
      if (!app.camFailed) startCam();
      // Switched back on after the camera had failed: offer the button again (iOS needs a tap).
      else if (app.prevShooter === false) showCamMsg('カメラを起動できませんでした。もう一度お試しください', true);
    }
    if (!me.shooter && !app.cameraReady) showCamMsg('このスマホは撮影に参加しません', false);
    app.prevShooter = me.shooter;
  }

  $('reopenResult').hidden = app.isHost || !app.guestVideoUrl || !$('result').hidden;
  const shooters = s.participants.filter((p) => p.shooter);
  $('peopleChip').textContent = `${s.participants.filter((p) => p.connected).length}人`;

  // Slot badge: where to stand.
  if (me?.shooter && Number.isInteger(me.slot)) {
    const b = document.createElement('b');
    b.textContent = circled(me.slot);
    const span = document.createElement('span');
    span.textContent = `左から${me.slot}番目 / ${shooters.length}台`;
    $('slotBadge').replaceChildren(b, span);
    $('slotBadge').hidden = false;
  } else {
    $('slotBadge').hidden = true;
  }

  if (!app.capturing) {
    if (!app.isHost) setGuestStatus(guestStatusText(s));
    else if (s.shot?.status !== 'capturing') setGuestStatus(''); // the host sees results in its panel
  }

  $('hostPanel').hidden = !app.isHost;
  if (app.isHost) renderHost();
}

/** What a guest should be told, derived from the room state alone (so it never goes stale). */
function guestStatusText(s) {
  const shot = s.shot;
  const me = s.participants.find((p) => p.pid === app.pid);
  if (!shot || shot.status === 'error') {
    if (!me?.shooter) return 'このスマホは今回は撮影に参加しません';
    return app.cameraReady ? '準備OK。十字を被写体に合わせて、ホストの合図を待ちましょう' : '';
  }
  const mine = shot.received.find((r) => r.pid === app.pid);
  switch (shot.status) {
    case 'capturing':
      if (mine?.ok) return '送信完了！ ほかのスマホの写真を待っています';
      // What happened on this phone (e.g. it had to skip) is more accurate than the host's view.
      if (app.outcome?.shotId === shot.shotId) return app.outcome.text;
      return mine ? '写真を送信中…' : '撮影中です（このスマホは参加していません）';
    case 'processing':
    case 'prepared':
      return 'ホストが動画を編集しています…';
    case 'rendering':
      return 'ホストが動画を作成中…';
    case 'done':
      return '動画ができました！ もう一度撮るときはホストの合図を待ちましょう';
  }
  return '';
}

// ---------- host panel ----------

const player = new PreviewPlayer($('preview'));
const edit = {
  shotId: null,
  prepGen: 0,
  order: [],
  urls: {}, // pid -> preview url
  report: {}, // pid -> alignment report
  adjust: {},
  selected: null,
  mode: 'boomerang',
  intervalMs: 120,
  durationSec: 4,
  align: true,
};

for (const [value, label] of Object.entries(MODE_LABELS)) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  $('mode').append(o);
}

function setPanelOpen(open) {
  $('hostPanel').classList.toggle('collapsed', !open);
  $('panelToggle').setAttribute('aria-expanded', String(open));
}
$('panelToggle').addEventListener('click', () => setPanelOpen($('hostPanel').classList.contains('collapsed')));

let shownJoinUrl = null;
function renderHost() {
  const s = app.state;

  if (shownJoinUrl !== s.joinUrl) {
    shownJoinUrl = s.joinUrl;
    $('qr').src = qrDataUrl(s.joinUrl);
    $('joinUrl').textContent = s.joinUrl;
    const insecure = location.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    $('httpWarn').hidden = !insecure;
  }

  $('lockRoom').checked = !!s.locked;

  // Participants in order.
  const list = $('people');
  list.innerHTML = '';
  s.participants.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = `person${p.connected ? '' : ' offline'}${p.shooter ? '' : ' idle'}`;
    const state = !p.connected ? '切断' : !p.shooter ? '撮影しない' : p.landscape ? '横向き' : p.ready ? 'カメラOK' : 'カメラ準備中';
    li.innerHTML = `
      <span class="num">${p.slot ? circled(p.slot) : '–'}</span>
      <span class="name">${esc(p.name)}${p.pid === app.pid ? ' <small>(あなた)</small>' : ''}</span>
      <span class="pstate ${p.ready && p.connected && p.shooter ? 'ok' : ''}">${state}</span>
      <span class="actions">
        <button class="icon" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="左へ">↑</button>
        <button class="icon" data-act="down" ${i === s.participants.length - 1 ? 'disabled' : ''} aria-label="右へ">↓</button>
        <button class="icon" data-act="shooter" aria-label="撮影する/しない">${p.shooter ? '📷' : '🚫'}</button>
        ${p.isHost ? '' : '<button class="icon" data-act="remove" aria-label="外す">✕</button>'}
      </span>`;
    li.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', () => {
        const order = s.participants.map((x) => x.pid);
        const act = b.dataset.act;
        if (act === 'up' || act === 'down') {
          const j = act === 'up' ? i - 1 : i + 1;
          [order[i], order[j]] = [order[j], order[i]];
          send({ t: 'order', order });
        } else if (act === 'shooter') {
          send({ t: 'shooter', pid: p.pid, shooter: !p.shooter });
          if (p.pid === app.pid && !p.shooter) {
            // Inside the tap: iOS only grants the motion sensor from a user gesture.
            requestMotionPermission().then((ok) => ok && startLevel());
            app.camFailed = false;
          }
        } else if (act === 'remove') {
          send({ t: 'remove', pid: p.pid });
        }
      }),
    );
    list.append(li);
  });

  // Shutter
  const readyShooters = s.participants.filter((p) => p.shooter && p.connected && p.ready).length;
  const capturing = s.shot?.status === 'capturing';
  $('shutter').disabled = readyShooters === 0 || capturing;
  $('shutterHint').textContent = capturing
    ? '撮影中…'
    : readyShooters === 0
      ? 'カメラを起動した参加者がいません'
      : readyShooters < 3
        ? `カメラ準備OK: ${readyShooters}台（3台以上がおすすめ）`
        : `カメラ準備OK: ${readyShooters}台`;

  renderShot();
}

$('shutter').addEventListener('click', () => {
  if (prepareTimer) sendPrepare(); // keep a pending edit of the previous shot
  send({ t: 'arm', delayMs: Number($('delay').value) });
  if (app.cameraReady) setPanelOpen(false); // fold the panel so the host can aim too
});

const STATUS_TEXT = {
  capturing: '写真を集めています…',
  processing: '位置を補正中…',
  prepared: '準備OK',
  rendering: '動画を作成中…',
  done: '完成',
  error: 'エラー',
};

function renderShot() {
  const shot = app.state.shot;
  $('shotBlock').hidden = !shot;
  if (!shot) return;
  const nameOf = (pid) => app.state.participants.find((p) => p.pid === pid)?.name ?? '退出した参加者';

  $('shotStatus').textContent = shot.status === 'error' ? `エラー: ${shot.error}` : STATUS_TEXT[shot.status];
  if (shot.warning && shot.warning !== shownWarning) {
    shownWarning = shot.warning;
    toast(shot.warning, 5000);
  }
  $('shotStatus').className = `status ${shot.status}`;

  $('received').innerHTML = shot.received
    .map(
      (r) =>
        `<li class="${r.ok ? 'ok' : ''}">${r.ok ? '✓' : r.skipped ? '✕' : '…'} ${esc(nameOf(r.pid))}${r.skipped ? ' <small class="bad">撮影できず</small>' : ''}${
          r.ok && r.errMs !== null ? ` <small class="${Math.abs(r.errMs) > 50 ? 'bad' : ''}">${r.errMs > 0 ? '+' : ''}${r.errMs}ms</small>` : ''
        }</li>`,
    )
    .join('');

  // New shot → reset the editor.
  if (edit.shotId !== shot.shotId) {
    edit.shotId = shot.shotId;
    edit.prepGen = 0;
    edit.order = [];
    edit.adjust = {};
    edit.selected = null;
    edit.align = app.state.caps.align;
    clearTimeout(prepareTimer);
    prepareTimer = null;
    shownWarning = null;
    app.lastVideoUrl = null;
    $('videoOut').hidden = true;
    $('adjust').hidden = true;
  }

  $('alignWrap').hidden = !app.state.caps.align;
  $('align').checked = edit.align;

  const prepared = shot.prepared;
  $('editor').hidden = !prepared;
  if (prepared && prepared.gen !== edit.prepGen) {
    edit.prepGen = prepared.gen;
    edit.urls = {};
    edit.report = {};
    prepared.order.forEach((pid, i) => {
      edit.urls[pid] = prepared.previews[i];
      edit.report[pid] = prepared.report[i];
    });
    // Keep the host's local order if it only differs by in-flight changes.
    const sameSet = edit.order.length === prepared.order.length && edit.order.every((pid) => edit.urls[pid]);
    if (!sameSet) edit.order = prepared.order.slice();
    renderEditor();
  }
  const busy = shot.status === 'processing' || shot.status === 'rendering' || shot.status === 'capturing';
  $('render').disabled = busy || !prepared;
  $('render').textContent = shot.status === 'rendering' ? '動画を作成中…' : '動画を作成';
  $('previewLabel').textContent = shot.status === 'processing' ? '補正中…' : 'プレビュー';

  if (shot.video && shot.video.url !== app.lastVideoUrl) {
    app.lastVideoUrl = shot.video.url;
    $('videoOut').hidden = false;
    $('hostVideo').src = shot.video.url;
    setDownload($('hostDownload'), shot.video.url, shot.video.mime);
    fetch(shot.video.url)
      .then((r) => r.blob())
      .then((blob) => prepareShareFile(shot.video.url, blob, shot.video.mime))
      .catch(() => {});
  }
}

function renderEditor() {
  player.setFrames(edit.order.map((pid) => ({ pid, url: edit.urls[pid] })));
  configurePlayer();
  const ol = $('thumbs');
  ol.innerHTML = '';
  const nameOf = (pid) => app.state.participants.find((p) => p.pid === pid)?.name ?? '';
  edit.order.forEach((pid, i) => {
    const li = document.createElement('li');
    li.className = `thumb${edit.selected === pid ? ' selected' : ''}`;
    const rep = edit.report[pid];
    const adjusted = edit.adjust[pid] && Object.entries(edit.adjust[pid]).some(([k, v]) => v !== (k === 's' ? 1 : 0));
    li.innerHTML = `
      <button class="pick" aria-label="${i + 1}枚目を調整">
        <img src="${edit.urls[pid]}" alt="">
        <span class="n">${circled(i + 1)}</span>
        ${rep && rep.ok === false ? '<span class="badge warn">補正できず</span>' : ''}
        ${adjusted ? '<span class="badge">調整済</span>' : ''}
      </button>
      <span class="who">${esc(nameOf(pid))}</span>
      <span class="move">
        <button class="icon" data-d="-1" ${i === 0 ? 'disabled' : ''} aria-label="前へ">◀</button>
        <button class="icon" data-d="1" ${i === edit.order.length - 1 ? 'disabled' : ''} aria-label="後へ">▶</button>
      </span>`;
    li.querySelector('.pick').addEventListener('click', () => selectFrame(edit.selected === pid ? null : pid));
    li.querySelectorAll('[data-d]').forEach((b) =>
      b.addEventListener('click', () => {
        const j = i + Number(b.dataset.d);
        [edit.order[i], edit.order[j]] = [edit.order[j], edit.order[i]];
        renderEditor();
        requestPrepare();
      }),
    );
    ol.append(li);
  });
}

function configurePlayer() {
  let onion = null;
  if (edit.selected && $('onion').checked) {
    const i = edit.order.indexOf(edit.selected);
    const basePid = edit.order[i > 0 ? i - 1 : i + 1] ?? edit.selected;
    onion = { pid: edit.selected, basePid };
  }
  player.configure({ mode: edit.mode, intervalMs: edit.intervalMs, durationSec: edit.durationSec, adjust: edit.adjust, onion });
}

let shownWarning = null;
let prepareTimer = null;
function sendPrepare() {
  clearTimeout(prepareTimer);
  prepareTimer = null;
  send({ t: 'prepare', shotId: edit.shotId, order: edit.order, align: edit.align });
}
function requestPrepare() {
  clearTimeout(prepareTimer);
  prepareTimer = setTimeout(sendPrepare, 700);
}

function selectFrame(pid) {
  edit.selected = pid;
  $('adjust').hidden = !pid; // manual adjustment works without OpenCV
  if (pid) {
    const a = edit.adjust[pid] ?? { dx: 0, dy: 0, s: 1, r: 0 };
    $('adjDx').value = a.dx;
    $('adjDy').value = a.dy;
    $('adjS').value = a.s;
    $('adjR').value = a.r;
    $('adjustTitle').textContent = `${circled(edit.order.indexOf(pid) + 1)} の手動調整`;
  }
  renderEditor();
}

for (const id of ['adjDx', 'adjDy', 'adjS', 'adjR']) {
  $(id).addEventListener('input', () => {
    if (!edit.selected) return;
    edit.adjust[edit.selected] = {
      dx: Number($('adjDx').value),
      dy: Number($('adjDy').value),
      s: Number($('adjS').value),
      r: Number($('adjR').value),
    };
    configurePlayer();
  });
  $(id).addEventListener('change', () => renderEditor());
}
$('adjustReset').addEventListener('click', () => {
  if (!edit.selected) return;
  delete edit.adjust[edit.selected];
  selectFrame(edit.selected);
});
$('adjustClose').addEventListener('click', () => selectFrame(null));
$('onion').addEventListener('change', configurePlayer);

$('mode').addEventListener('change', () => {
  edit.mode = $('mode').value;
  configurePlayer();
});
$('interval').addEventListener('input', () => {
  edit.intervalMs = Number($('interval').value);
  $('intervalVal').textContent = `${edit.intervalMs}ms`;
  configurePlayer();
});
$('duration').addEventListener('input', () => {
  edit.durationSec = Number($('duration').value);
  $('durationVal').textContent = `${edit.durationSec}秒`;
  configurePlayer();
});
$('align').addEventListener('change', () => {
  edit.align = $('align').checked;
  requestPrepare();
});

$('render').addEventListener('click', () => {
  // A pending re-alignment goes first (the host runs them in order), so previews stay current.
  if (prepareTimer) sendPrepare();
  send({
    t: 'render',
    shotId: edit.shotId,
    order: edit.order,
    align: edit.align,
    mode: edit.mode,
    intervalMs: edit.intervalMs,
    durationSec: edit.durationSec,
    adjust: edit.adjust,
  });
});

$('lockRoom').addEventListener('change', () => send({ t: 'lock', locked: $('lockRoom').checked }));
$('endRoom').addEventListener('click', async () => {
  if (!app.room || !confirm('ルームを終了しますか？ 参加者との接続が切れ、写真と動画も消えます。')) return;
  send({ t: 'end' });
  await deleteHost(hostRecordId(app.secret));
  setTimeout(() => location.assign(location.pathname + location.search), 600);
});

$('copyLink').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(app.state.joinUrl);
    toast('リンクをコピーしました');
  } catch {
    toast('コピーできませんでした');
  }
});
$('shareLink').addEventListener('click', async () => {
  const url = app.state.joinUrl;
  if (navigator.share) {
    navigator.share({ title: 'Bullet Cam', text: '一緒に回り込み動画を撮ろう！', url }).catch(() => {});
  } else {
    $('copyLink').click();
  }
});

// ---------- finished video ----------

const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
const MAX_VIDEO_BYTES = 80 * 1024 * 1024;

function looksLikeVideo(b, mime) {
  if (mime === 'video/mp4') return b.length >= 8 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp';
  return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3; // WebM/EBML
}

/** Guests receive the finished video itself from the host (there is no server to fetch it from). */
/**
 * A guest that (re)connected after the video was made asks the host for it, once per connection
 * (the host pushes new videos to everyone online by itself, and limits how often it resends).
 */
function askForVideo(state) {
  const v = state.shot?.video;
  if (!v || !app.linkOpen || !app.askVideo) return;
  app.askVideo = false;
  if (`${state.shot.shotId}:${v.gen}` === app.guestVideoKey) return;
  send({ t: 'getVideo', shotId: state.shot.shotId, gen: v.gen });
}

function onVideoData({ shotId, gen, mime, data: raw }) {
  if (app.isHost) return;
  const ext = VIDEO_TYPES[mime];
  // PeerJS hands over big binary payloads as a Uint8Array, small ones as an ArrayBuffer.
  const data = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
  if (!ext || typeof shotId !== 'string' || !data || data.byteLength > MAX_VIDEO_BYTES || !looksLikeVideo(data, mime)) {
    console.warn('ignored an invalid video message');
    return;
  }
  const key = `${shotId}:${gen}`;
  if (key === app.guestVideoKey) return;
  app.guestVideoKey = key;
  if (app.guestVideoUrl) URL.revokeObjectURL(app.guestVideoUrl);
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  app.guestVideoUrl = url;
  $('resultVideo').src = url;
  setDownload($('resultDownload'), url, mime);
  $('result').dataset.url = url;
  prepareShareFile(url, blob, mime);
  // Do not cover the viewfinder while a newer shot is being taken.
  const busy = app.capturing || !$('countdown').hidden || (app.lastShotId && app.lastShotId !== shotId);
  if (busy) $('reopenResult').hidden = false;
  else openResult();
}

function setDownload(a, url, mime) {
  a.href = url;
  a.download = `bullet-cam-${app.secret.slice(0, 6)}.${VIDEO_TYPES[mime] ?? 'mp4'}`;
}

function openResult() {
  $('result').hidden = false;
  $('reopenResult').hidden = true;
  $('resultVideo').play().catch(() => {});
}

// iOS only opens the share sheet if share() runs straight from the tap, so the File is made ahead
// of time. Only the latest video is kept.
let shareFile = null; // { url, file }
function prepareShareFile(url, blob, mime) {
  if (!navigator.canShare) return;
  shareFile = { url, file: new File([blob], `bullet-cam-${app.secret.slice(0, 6)}.${VIDEO_TYPES[mime] ?? 'mp4'}`, { type: mime }) };
}

function shareVideo(url) {
  const file = shareFile?.url === url ? shareFile.file : null;
  if (file && navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: 'Bullet Cam' }).catch(() => {});
  } else if (file || !navigator.canShare) {
    toast('このブラウザでは共有できません。「保存」をお使いください');
  } else {
    toast('動画を準備中です。少し待ってからもう一度押してください');
  }
}

$('resultShare').addEventListener('click', () => shareVideo($('result').dataset.url));
$('hostShare').addEventListener('click', () => app.lastVideoUrl && shareVideo(app.lastVideoUrl));
$('resultClose').addEventListener('click', () => {
  $('result').hidden = true;
  $('resultVideo').pause();
  $('reopenResult').hidden = !app.guestVideoUrl;
});
$('reopenResult').addEventListener('click', openResult);

route();
