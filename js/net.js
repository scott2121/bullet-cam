// Phone-to-phone networking. The host's page plays the part a server used to play:
// guests open a direct WebRTC data channel to it (PeerJS). The free PeerJS cloud
// service is only used to introduce the phones to each other (signalling), plus
// its public STUN/TURN servers for networks that block direct connections.
//
// `local` mode replaces WebRTC with a BroadcastChannel, so several copies of the app
// in one browser (the lab.html demo) can talk without any network at all.
//
// Messages are plain objects; ArrayBuffer fields (photos, videos) are allowed.
// Anyone with the invite link can connect, so the host side limits what an
// unidentified or misbehaving connection can cost it (count, bytes, time).

const HEARTBEAT_MS = 2000;
const LOCAL_TIMEOUT_MS = 7000;

// Host-side limits per connection.
const MAX_CONNECTIONS = 40;
const MAX_UNAUTHED = 10; // connections that have not proven they have the link; the oldest makes way
const MAX_CONNECTIONS_PER_PEER = 2;
const OPEN_TIMEOUT_MS = 15000; // offer made but channel never opened
const AUTH_TIMEOUT_MS = 6000; // opened but never identified itself
const PRE_AUTH_BYTES = 32 * 1024;
const BYTES_PER_WINDOW = 60 * 1024 * 1024; // after identification: about 20 photos a minute
const BYTE_WINDOW_MS = 60_000;
const MAX_PENDING_CHUNKED = 3; // PeerJS reassembles big messages from chunks; allow only a few at once
const MAX_MESSAGE_BYTES = 14 * 1024 * 1024; // the biggest thing a guest sends is one photo
const PEERJS_CHUNK = 16300; // PeerJS chunkedMTU
const CHUNKED_STALL_MS = 60_000; // a big message must finish arriving within this
// Guest-side: what the other end may send before it has proven to be the host.
const GUEST_PRE_AUTH_BYTES = 64 * 1024;

let peerjsLoading = null;
function loadPeerJs() {
  if (window.Peer) return Promise.resolve(window.Peer);
  peerjsLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/peerjs.min.js', import.meta.url).href;
    s.onload = () => (window.Peer ? resolve(window.Peer) : reject(new Error('PeerJSを読み込めませんでした')));
    s.onerror = () => {
      peerjsLoading = null;
      s.remove();
      reject(new Error('PeerJSを読み込めませんでした'));
    };
    document.head.append(s);
  });
  return peerjsLoading;
}

/** Only our own serializer may be instantiated from a remote offer (PeerJS looks it up by a remote-chosen name). */
function hardenPeer(peer) {
  const binary = peer._serializers?.binary;
  if (binary) peer._serializers = Object.assign(Object.create(null), { binary });
  peer.on('call', (call) => safeClose(call));
}

function safeClose(conn) {
  try {
    conn.close();
  } catch {
    /* ignore */
  }
}

function safeDestroy(peer) {
  try {
    peer.destroy();
  } catch (err) {
    console.warn(err);
  }
}

class Emitter {
  constructor() {
    this.handlers = {};
  }
  on(type, fn) {
    (this.handlers[type] ??= []).push(fn);
    return this;
  }
  emit(type, ...args) {
    for (const fn of this.handlers[type] ?? []) {
      try {
        fn(...args);
      } catch (err) {
        console.error(err);
      }
    }
  }
}

export function randomId(n = 12) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 248 && out.length < n) out += a[b % 62];
    }
  }
  return out;
}
export const newSecret = () => randomId(22);

// ---------------------------------------------------------------- host side

/**
 * Events: 'status' (state: 'connecting'|'open'|'error', detail), 'connect' (cid),
 * 'data' (cid, msg), 'close' (cid).
 * A connection is closed unless the room calls markAuthed(cid) soon after it opens.
 */
export class HostNet extends Emitter {
  constructor({ peerId, channelName, local }) {
    super();
    this.peerId = peerId;
    this.channelName = channelName;
    this.local = local;
    this.conns = new Map(); // cid -> { send, close, peer, authed, bytes, windowStart, conn? }
    this.pending = new Map(); // PeerJS connections not open yet -> when offered
    this.destroyed = false;
  }

  async start() {
    if (this.local) return this.startLocal();
    const Peer = await loadPeerJs();
    this.emit('status', 'connecting');
    let initialAttempts = 0;
    let backoff = 1000;
    const open = () => {
      if (this.destroyed) return;
      const peer = new Peer(this.peerId, { debug: 1 });
      hardenPeer(peer);
      this.peer = peer;
      let everOpened = false;
      peer.on('open', () => {
        everOpened = true;
        backoff = 1000;
        this.emit('status', 'open');
      });
      peer.on('connection', (conn) => this.acceptPeerConn(conn));
      peer.on('disconnected', () => {
        // Lost the signalling server only; open data channels keep working. Get the id back.
        if (this.destroyed || peer.destroyed) return;
        this.emit('status', 'connecting');
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          if (!peer.destroyed && peer.disconnected) peer.reconnect();
        }, backoff);
        backoff = Math.min(15000, backoff * 2);
      });
      peer.on('error', (err) => {
        if (this.destroyed) return;
        if (err.type === 'unavailable-id') {
          if (everOpened && !peer.destroyed) {
            // Someone holds our id while we were briefly offline. Keep our live connections
            // (PeerJS only disconnected from the server) and keep trying to get it back.
            this.emit('status', 'connecting', 'ルームの接続IDを取り戻しています…');
            return;
          }
          // Right after a reload the previous page may still hold the id for a few seconds.
          safeDestroy(peer);
          if (initialAttempts++ < 20) {
            this.emit('status', 'connecting', 'ルームを再開しています…');
            setTimeout(open, 1500);
          } else {
            this.emit('status', 'error', 'このルームの接続IDが使われています。しばらくしてから開き直してください');
          }
        } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
          this.emit('status', 'connecting', '接続サーバーに再接続しています…');
          if (peer.destroyed) setTimeout(open, backoff);
        } else if (err.type !== 'peer-unavailable') {
          this.emit('status', 'error', err.message ?? String(err));
        }
      });
    };
    open();
  }

  acceptPeerConn(conn) {
    if (typeof conn?.on !== 'function' || conn.serialization !== 'binary' || this.destroyed) {
      if (typeof conn?.close === 'function') safeClose(conn);
      return;
    }
    const remote = typeof conn.peer === 'string' ? conn.peer : '';
    const fromSamePeer =
      [...this.conns.values()].filter((i) => i.peer === remote).length + [...this.pending.keys()].filter((c) => c.peer === remote).length;
    if (fromSamePeer >= MAX_CONNECTIONS_PER_PEER) {
      safeClose(conn);
      return;
    }
    // Strangers that never prove anything must not crowd out real guests: drop the oldest.
    const unauthed = [...this.pending].map(([c, t]) => ({ t, drop: () => this.pending.delete(c) && safeClose(c) }));
    for (const [id, i] of this.conns) if (!i.authed) unauthed.push({ t: i.createdAt, drop: () => this.close(id) });
    if (unauthed.length >= MAX_UNAUTHED) unauthed.sort((a, b) => a.t - b.t)[0].drop();
    if (this.conns.size + this.pending.size >= MAX_CONNECTIONS) {
      safeClose(conn);
      return;
    }
    // Never key anything by an id the remote side chose.
    const cid = `p:${randomId(16)}`;
    this.pending.set(conn, performance.now());
    const openTimer = setTimeout(() => {
      if (this.pending.delete(conn)) safeClose(conn);
    }, OPEN_TIMEOUT_MS);
    conn.on('open', () => {
      clearTimeout(openTimer);
      if (!this.pending.delete(conn) || this.destroyed) {
        safeClose(conn);
        return;
      }
      const info = {
        conn,
        peer: remote,
        authed: false,
        createdAt: performance.now(),
        bytes: 0,
        windowStart: performance.now(),
        send: (m) => conn.open && conn.send(m),
        close: () => safeClose(conn),
      };
      this.conns.set(cid, info);
      conn.dataChannel?.addEventListener('message', (e) => this.countBytes(cid, info, e.data));
      info.authTimer = setTimeout(() => !info.authed && this.close(cid), AUTH_TIMEOUT_MS);
      this.emit('connect', cid);
    });
    conn.on('data', (msg) => this.conns.has(cid) && this.emit('data', cid, msg));
    const gone = () => {
      clearTimeout(openTimer);
      this.pending.delete(conn);
      this.dropped(cid);
    };
    conn.on('close', gone);
    conn.on('error', gone);
    // iceConnectionState 'failed'/'closed' does not always fire 'close'.
    conn.on('iceStateChanged', (s) => {
      if (s === 'failed' || s === 'closed') {
        safeClose(conn);
        gone();
      }
    });
  }

  countBytes(cid, info, data) {
    if (!this.conns.has(cid)) return;
    const n = data?.byteLength ?? data?.length ?? 0;
    const now = performance.now();
    if (now - info.windowStart > BYTE_WINDOW_MS) {
      info.windowStart = now;
      info.bytes = 0;
    }
    info.bytes += n;
    const limit = info.authed ? BYTES_PER_WINDOW : PRE_AUTH_BYTES;
    if (info.bytes > limit || !this.chunksOk(info, now)) {
      console.warn('closing a connection that sent too much');
      this.close(cid);
    }
  }

  /** PeerJS keeps every chunk of a half-received message: bound how much that can be. */
  chunksOk(info, now) {
    const pending = info.conn?._chunkedData;
    if (!pending) return true;
    const ids = Object.keys(pending);
    if (ids.length > MAX_PENDING_CHUNKED) return false;
    info.chunkSeen ??= new Map();
    let total = 0;
    for (const id of ids) {
      const total1 = Number(pending[id]?.total) || 0;
      total += total1 * PEERJS_CHUNK;
      if (!info.chunkSeen.has(id)) info.chunkSeen.set(id, now);
      if (now - info.chunkSeen.get(id) > CHUNKED_STALL_MS) return false;
    }
    for (const id of info.chunkSeen.keys()) if (!(id in pending)) info.chunkSeen.delete(id);
    return total <= MAX_MESSAGE_BYTES;
  }

  /** Bytes still waiting to go out on a connection. */
  backlog(cid) {
    const conn = this.conns.get(cid)?.conn;
    if (!conn || !conn.open) return 0;
    return (conn.bufferSize ?? 0) * PEERJS_CHUNK + (conn.dataChannel?.bufferedAmount ?? 0);
  }

  dropped(cid) {
    const info = this.conns.get(cid);
    if (!info) return;
    clearTimeout(info.authTimer);
    this.conns.delete(cid);
    this.emit('close', cid);
  }

  markAuthed(cid) {
    const info = this.conns.get(cid);
    if (!info) return;
    info.authed = true;
    info.bytes = 0;
    info.windowStart = performance.now();
    clearTimeout(info.authTimer);
  }

  /** The remote side's network identity (PeerJS id, or the local-mode sender id). */
  remoteId(cid) {
    return this.conns.get(cid)?.peer ?? null;
  }

  startLocal() {
    const ch = new BroadcastChannel(this.channelName);
    this.channel = ch;
    const byFrom = new Map(); // guest-chosen id -> cid
    ch.onmessage = ({ data }) => {
      if (!data || data.to !== 'host' || typeof data.from !== 'string' || !/^g-[A-Za-z0-9]{8}$/.test(data.from)) return;
      const from = data.from;
      let cid = byFrom.get(from);
      let info = cid && this.conns.get(cid);
      if (data.type === 'hello') {
        if (info?.talked) {
          // This guest gave up on its connection (it thinks it was cut off): start a fresh one.
          byFrom.delete(from);
          this.dropped(cid);
          info = null;
        }
        if (!info) {
          if (this.conns.size >= MAX_CONNECTIONS) return;
          const newCid = `l:${randomId(16)}`;
          cid = newCid;
          info = {
            peer: from,
            authed: false,
            lastSeen: performance.now(),
            send: (m) => ch.postMessage({ to: from, from: 'host', type: 'data', payload: m }),
            close: () => {
              ch.postMessage({ to: from, from: 'host', type: 'bye' });
              byFrom.delete(from);
            },
          };
          byFrom.set(from, newCid);
          this.conns.set(newCid, info);
          info.authTimer = setTimeout(() => !info.authed && this.close(newCid), AUTH_TIMEOUT_MS);
          this.emit('connect', newCid);
        }
        // Answer every hello: a guest that missed the first welcome keeps asking.
        ch.postMessage({ to: from, from: 'host', type: 'welcome' });
        info.lastSeen = performance.now();
      } else if (!info) {
        // A guest of a previous page of this host (it reloaded): make it introduce itself again.
        if (data.type !== 'bye') ch.postMessage({ to: from, from: 'host', type: 'bye' });
        return;
      } else if (data.type === 'ping') {
        info.lastSeen = performance.now();
      } else if (data.type === 'data') {
        info.lastSeen = performance.now();
        info.talked = true;
        this.emit('data', cid, data.payload);
      } else if (data.type === 'bye') {
        byFrom.delete(from);
        this.dropped(cid);
      }
    };
    this.localTimer = setInterval(() => {
      ch.postMessage({ to: '*', from: 'host', type: 'ping' });
      for (const [from, cid] of byFrom) {
        const info = this.conns.get(cid);
        if (!info || performance.now() - info.lastSeen > LOCAL_TIMEOUT_MS) {
          byFrom.delete(from);
          this.dropped(cid);
        }
      }
    }, HEARTBEAT_MS);
    this.emit('status', 'open');
  }

  send(cid, msg) {
    this.conns.get(cid)?.send(msg);
  }

  /** Resolves once a connection's outgoing queue has (nearly) emptied, or it closed, or maxMs passed. */
  async drain(cid, maxMs = 60000) {
    const t0 = performance.now();
    for (;;) {
      const conn = this.conns.get(cid)?.conn;
      if (!conn || !conn.open) return;
      if ((conn.bufferSize ?? 0) === 0 && (conn.dataChannel?.bufferedAmount ?? 0) < 256 * 1024) return;
      if (performance.now() - t0 > maxMs) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  close(cid) {
    const info = this.conns.get(cid);
    if (!info) return;
    info.close();
    this.dropped(cid);
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this.localTimer);
    clearTimeout(this.reconnectTimer);
    this.channel?.close();
    if (this.peer) safeDestroy(this.peer);
  }
}

// ---------------------------------------------------------------- guest side

/**
 * Events: 'status' (state: 'connecting'|'open'|'closed'|'searching', detail), 'data' (msg).
 * Until trust() is called for the current connection, only a little data is accepted.
 */
export class GuestNet extends Emitter {
  constructor({ peerId, channelName, local }) {
    super();
    this.hostId = peerId;
    this.channelName = channelName;
    this.local = local;
    this.conn = null;
    this.destroyed = false;
    this.retry = 0;
    this.trusted = false;
    this.connGen = 0; // bumps with every new connection
  }

  get isOpen() {
    return this.local ? !!this.localOpen : !!this.conn?.open;
  }

  /** This phone's own network identity, as the host sees it. */
  get myId() {
    return this.local ? this.localId : this.peer?.id;
  }

  /** Connection `gen` (connGen when it opened) has proven to be the real host. */
  trust(gen) {
    if (gen === this.connGen && this.isOpen) this.trusted = true;
  }

  /** Waits longer before the next attempt (the host asked us to come back later). */
  slowDown() {
    this.retry = Math.max(this.retry, 3);
  }

  async connect() {
    if (this.local) return this.connectLocal();
    const Peer = await loadPeerJs();
    this.emit('status', 'connecting');
    const peer = new Peer({ debug: 1 });
    hardenPeer(peer);
    peer.on('connection', (c) => safeClose(c)); // guests accept nothing
    this.peer = peer;
    // Also fires again after reconnecting to the signalling server: keep a working link.
    peer.on('open', () => this.peer === peer && !this.conn && this.dial());
    peer.on('disconnected', () => {
      if (!this.destroyed && !peer.destroyed) setTimeout(() => !peer.destroyed && peer.disconnected && peer.reconnect(), 1000);
    });
    peer.on('error', (err) => {
      if (this.destroyed || this.peer !== peer) return;
      if (err.type === 'peer-unavailable') {
        // The host is not online (yet / any more): keep looking.
        this.emit('status', 'searching');
        this.scheduleDial();
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        // Only the introduction service is gone; an open link to the host keeps working.
        if (this.conn?.open && !peer.destroyed) return;
        this.emit('status', 'connecting', '接続サーバーに再接続しています…');
        this.scheduleDial();
      } else {
        this.emit('status', 'closed', err.message ?? String(err));
        this.scheduleDial();
      }
    });
  }

  dial() {
    if (this.destroyed || this.conn) return; // a connection is open or on its way
    if (!this.peer || this.peer.destroyed) {
      // PeerJS gives up on its own before it ever reached the server: start over with a new one.
      if (this.peer) safeDestroy(this.peer);
      this.peer = null;
      clearTimeout(this.dialTimer);
      this.dialTimer = setTimeout(() => this.connect().catch(() => this.scheduleDial()), Math.min(5000, 800 * 2 ** this.retry++));
      return;
    }
    if (this.peer.disconnected || !this.peer.open) {
      this.scheduleDial();
      return;
    }
    clearTimeout(this.dialTimer);
    const conn = this.peer.connect(this.hostId, { reliable: true, serialization: 'binary' });
    this.conn = conn;
    this.connGen++;
    this.trusted = false;
    let opened = false;
    let bytes = 0;
    const lost = () => {
      clearTimeout(giveUp);
      if (this.conn !== conn) return;
      this.conn = null;
      this.trusted = false;
      this.emit('status', opened ? 'closed' : 'searching');
      this.scheduleDial();
    };
    const giveUp = setTimeout(() => {
      if (!opened && this.conn === conn) {
        safeClose(conn);
        lost();
      }
    }, 15000);
    conn.on('open', () => {
      opened = true;
      clearTimeout(giveUp);
      this.retry = 0;
      conn.dataChannel?.addEventListener('message', (e) => {
        if (this.conn !== conn || this.trusted) return;
        bytes += e.data?.byteLength ?? e.data?.length ?? 0;
        if (bytes > GUEST_PRE_AUTH_BYTES) this.redial();
      });
      this.emit('status', 'open');
    });
    conn.on('data', (msg) => this.conn === conn && this.emit('data', msg));
    conn.on('close', lost);
    conn.on('error', lost);
    conn.on('iceStateChanged', (s) => (s === 'failed' || s === 'closed') && lost());
  }

  /** Drops the current connection (e.g. it failed to prove it is the host) and dials again later. */
  redial() {
    this.trusted = false;
    if (this.local) {
      if (this.localOpen) this.channel.postMessage({ to: 'host', from: this.localId, type: 'bye' });
      this.localOpen = false;
      this.emit('status', 'closed');
      return;
    }
    const c = this.conn;
    this.conn = null;
    if (c) safeClose(c);
    this.emit('status', 'closed');
    this.scheduleDial();
  }

  scheduleDial() {
    if (this.destroyed) return;
    clearTimeout(this.dialTimer);
    const delay = Math.min(5000, 800 * 2 ** this.retry++);
    this.dialTimer = setTimeout(() => this.dial(), delay);
  }

  connectLocal() {
    const ch = new BroadcastChannel(this.channelName);
    this.channel = ch;
    const me = `g-${randomId(8)}`;
    this.localId = me;
    let lastHost = 0;
    ch.onmessage = ({ data }) => {
      if (!data || (data.to !== me && data.to !== '*') || data.from !== 'host') return;
      lastHost = performance.now();
      if (data.type === 'welcome' && !this.localOpen) {
        this.localOpen = true;
        this.connGen++;
        this.trusted = false;
        this.emit('status', 'open');
      } else if (data.type === 'data' && this.localOpen) {
        this.emit('data', data.payload);
      } else if (data.type === 'bye' && this.localOpen) {
        this.localOpen = false;
        this.emit('status', 'closed');
      }
    };
    const hello = () => ch.postMessage({ to: 'host', from: me, type: this.localOpen ? 'ping' : 'hello' });
    this.emit('status', 'searching');
    hello();
    this.localTimer = setInterval(() => {
      if (this.localOpen && performance.now() - lastHost > LOCAL_TIMEOUT_MS) {
        this.localOpen = false;
        this.emit('status', 'closed');
      }
      hello();
    }, HEARTBEAT_MS);
    addEventListener('pagehide', () => ch.postMessage({ to: 'host', from: me, type: 'bye' }));
  }

  send(msg) {
    if (this.local) {
      if (this.localOpen) this.channel.postMessage({ to: 'host', from: this.localId, type: 'data', payload: msg });
      return !!this.localOpen;
    }
    if (!this.conn?.open) return false;
    this.conn.send(msg);
    return true;
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.dialTimer);
    clearInterval(this.localTimer);
    if (this.channel) {
      this.channel.postMessage({ to: 'host', from: this.localId, type: 'bye' });
      this.channel.close();
    }
    if (this.peer) safeDestroy(this.peer);
  }
}
