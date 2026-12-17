// Remembers which rooms this device is hosting (IndexedDB, keyed by `id` = secret + lab seat), so the host can reload or even
// close and reopen the link and carry on as host. The host's private key is stored as a
// non-extractable CryptoKey. Records expire after a while; photos are never stored.

const DB = 'bulletcam';
const STORE = 'hosts';
const TTL_MS = 12 * 60 * 60 * 1000;

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const req = fn(store);
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export async function loadHost(id) {
  try {
    const rec = await tx('readonly', (s) => s.get(id));
    if (!rec) return null;
    if (Date.now() - rec.savedAt > TTL_MS) {
      await deleteHost(id);
      return null;
    }
    return rec;
  } catch (err) {
    console.warn('host store unavailable', err);
    return null;
  }
}

export async function saveHost(rec) {
  try {
    await tx('readwrite', (s) => s.put({ ...rec, savedAt: Date.now() }));
    return true;
  } catch (err) {
    console.warn('could not save host state', err);
    return false;
  }
}

export async function deleteHost(id) {
  try {
    await tx('readwrite', (s) => s.delete(id));
  } catch {
    /* nothing to do */
  }
}

/** Drops expired records (called when a new room is created). */
export async function pruneHosts() {
  try {
    const all = await tx('readonly', (s) => s.getAll());
    for (const rec of all ?? []) if (Date.now() - rec.savedAt > TTL_MS) await deleteHost(rec.id);
  } catch {
    /* ignore */
  }
}

/**
 * Makes sure only one tab of this browser hosts a room (two would fight over the peer id).
 * Resolves true when this tab holds the lock, false when another tab already does.
 */
export function holdHostLock(id) {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks
      .request(`bulletcam-host-${id}`, { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock ? new Promise(() => {}) : undefined; // keep it while the page lives
      })
      .catch(() => resolve(true));
  });
}
