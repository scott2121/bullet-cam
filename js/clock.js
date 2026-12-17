// Estimates the offset between this device's clock and the host phone's, NTP style.
// Local time is performance.now() (monotonic, same clock as requestVideoFrameCallback),
// so a scheduled shot is never moved by the phone adjusting its wall clock.

// Only recent exchanges count, so a stale sample cannot outlive a network or clock change.
const KEEP_MS = 15_000;
// performance.now() may stop while the phone sleeps while the host clock keeps going; the
// difference to Date.now() reveals that, and samples from before such a jump are dropped.
const MAX_SKEW_JUMP_MS = 50;

export class Clock {
  constructor() {
    this.samples = []; // {rtt, offset, at}
    this.pending = new Map();
    this.seq = 0;
    this.offset = null; // hostTime - performance.now()
    this.rtt = null;
    this.reference = false;
  }

  /** This device IS the reference clock (the host): offset 0, nothing to measure. */
  setReference() {
    this.reference = true;
    this.offset = 0;
    this.rtt = 0;
  }

  get synced() {
    return this.offset !== null;
  }

  /** Forget all samples (after reconnecting or waking up). */
  reset() {
    if (this.reference) return;
    this.samples = [];
    this.pending.clear();
    this.offset = null;
    this.rtt = null;
  }

  /** Server time now, in ms. */
  serverNow() {
    return performance.now() + (this.offset ?? 0);
  }

  /** performance.now() value at which the host clock reads `serverMs`. */
  toLocal(serverMs) {
    return serverMs - (this.offset ?? 0);
  }

  /** Uncertainty of the offset: half of the best round trip. */
  get uncertaintyMs() {
    return this.rtt === null ? null : this.rtt / 2;
  }

  makePing() {
    const id = ++this.seq;
    const c = performance.now();
    this.pending.set(id, c);
    if (this.pending.size > 50) this.pending.delete(this.pending.keys().next().value);
    return { t: 'ping', id, c };
  }

  onPong(msg) {
    if (this.reference) return;
    if (!Number.isFinite(msg.s)) return;
    const sent = this.pending.get(msg.id);
    if (sent === undefined) return;
    this.pending.delete(msg.id);
    const now = performance.now();
    const rtt = now - sent;
    if (rtt < 0 || rtt > 5000) return;
    // The host read its clock roughly in the middle of the round trip.
    const offset = msg.s - (sent + rtt / 2);
    const skew = Date.now() - now;
    // The host's clock can jump too (its phone slept): it reports its own skew as `k`.
    const hostSkew = Number.isFinite(msg.k) ? msg.k : null;
    const sameHostClock = (s) => s.hostSkew === null || hostSkew === null || Math.abs(s.hostSkew - hostSkew) < MAX_SKEW_JUMP_MS;
    this.samples = this.samples.filter((s) => now - s.at < KEEP_MS && Math.abs(s.skew - skew) < MAX_SKEW_JUMP_MS && sameHostClock(s));
    this.samples.push({ rtt, offset, at: now, skew, hostSkew });
    this.samples = this.samples.slice(-40);
    // The lowest-latency exchange is the most symmetric one, so trust it.
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.offset;
    this.rtt = best.rtt;
  }

  /** Sends `count` pings spaced `gapMs` apart through `send`. */
  async burst(send, count = 8, gapMs = 60) {
    if (this.reference) return;
    for (let i = 0; i < count; i++) {
      send(this.makePing());
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }
}
