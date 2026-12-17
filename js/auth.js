// Small crypto helpers for joining a room without a server.
//
// The invite link carries two things in its fragment (never sent to any web server):
//   r = the room secret (22 random characters). Guests prove they know it with an HMAC.
//   k = a fingerprint of the host's public key. The host proves it holds the private key
//       with a signature, so nobody else holding the link can pretend to be the host.
// The signalling server only ever sees a hash of the secret as the host's peer id.

const enc = new TextEncoder();

export function b64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text) {
  if (typeof text !== 'string' || text.length > 4096 || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad encoding');
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** The host's PeerJS id: derived from the secret, so the secret itself never leaves the phones. */
export async function hostPeerId(secret) {
  return `bulletcam-v2-${hex(await sha256(`peer|${secret}`)).slice(0, 32)}`;
}

/** Fingerprint of a raw public key, as put in the invite link. */
export async function keyTag(pubRaw) {
  return b64url(await sha256(pubRaw)).slice(0, 22);
}

/** A new host key pair. The private key cannot be exported, only stored (IndexedDB) and used. */
export async function newHostKey() {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  return { keyPair, pubRaw, tag: await keyTag(pubRaw) };
}

export async function sign(privateKey, text) {
  return b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(text)));
}

/** Checks that `pubB64` matches the fingerprint from the link and signed `text`. */
export async function verifyHost(tag, pubB64, sigB64, text) {
  try {
    const pubRaw = fromB64url(pubB64);
    if (pubRaw.length !== 65 || (await keyTag(pubRaw)) !== tag) return false;
    const key = await crypto.subtle.importKey('raw', pubRaw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromB64url(sigB64), enc.encode(text));
  } catch {
    return false;
  }
}

const hmacKeys = new Map();
async function hmacKey(secret) {
  if (!hmacKeys.has(secret)) {
    hmacKeys.set(secret, crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  return hmacKeys.get(secret);
}

/** A guest's proof that it knows the room secret, bound to its own peer id and a fresh nonce. */
export async function joinProof(secret, peerId, nonce) {
  return b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`join|${peerId}|${nonce}`)));
}

export async function checkJoinProof(secret, peerId, nonce, proof) {
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(proof), enc.encode(`join|${peerId}|${nonce}`));
  } catch {
    return false;
  }
}

export const hostAuthText = (secret, nonce, guestPeerId) => `host|${nonce}|${guestPeerId}|${secret}`;

export function randomToken(bytes = 16) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
