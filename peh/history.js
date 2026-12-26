// The local history store (see FORWARD.md): what this device decrypted each encrypted
// shtoot to, so history stays readable after the key that opened it is gone, and isn't
// decrypted again on every load. Entries are found by the SHA-256 of the envelope, so
// one belongs to that exact ciphertext whatever ID it comes with, and are encrypted
// with a key from crypto.js (historyKey), which differs between the web and Android.

const DB_NAME = 'shtoot-history';
const STORE = 'plain';

const toBase64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const hashOf = async (envelope) =>
  toBase64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(envelope)));

// Reads userID's whole store once. Returns { get(envelope), put(envelope, plaintext) }:
// get resolves to the stored plaintext or undefined; puts are written together.
export async function openHistory(userID, key) {
  const db = await openDb();
  const prefix = `${userID}|`;
  const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
  const tx = db.transaction(STORE, 'readonly');
  const [ids, values] = await Promise.all([
    request(tx.objectStore(STORE).getAllKeys(range)),
    request(tx.objectStore(STORE).getAll(range)),
  ]);
  const plain = new Map();
  await Promise.all(ids.map(async (id, i) => {
    try {
      const { iv, ct } = values[i];
      const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      plain.set(id.slice(prefix.length), new TextDecoder().decode(buf));
    } catch (_) {
      // Written with a key this device no longer has: decrypted again from the source.
    }
  }));

  let queue = [];
  let flushing = null;
  let failed = null;
  const flush = async () => {
    const batch = queue;
    queue = [];
    const rows = await Promise.all(batch.map(async ([hash, plaintext]) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
      return [hash, { iv, ct }];
    }));
    try {
      const wtx = db.transaction(STORE, 'readwrite');
      for (const [hash, row] of rows) wtx.objectStore(STORE).put(row, prefix + hash);
      await new Promise((resolve, reject) => { wtx.oncomplete = resolve; wtx.onerror = () => reject(wtx.error); });
    } catch (err) {
      // Not stored: forgotten here too, so they're decrypted and stored again later.
      for (const [hash] of batch) plain.delete(hash);
      failed = err;
      throw err;
    }
  };
  // A history's worth of puts arrives at once on a first load: one write for all.
  const schedule = () => {
    flushing ??= new Promise(r => setTimeout(r, 300)).then(flush)
      .catch(err => console.error('History not stored:', err))
      .finally(() => { flushing = null; if (queue.length) schedule(); });
  };

  return {
    async get(envelope) {
      return plain.get(await hashOf(envelope));
    },
    // Resolves once everything put so far is written; throws if a write failed.
    async settled() {
      while (flushing) await flushing;
      if (failed) {
        const err = failed;
        failed = null;
        throw err;
      }
    },
    async put(envelope, plaintext) {
      const hash = await hashOf(envelope);
      if (plain.get(hash) === plaintext) return;
      plain.set(hash, plaintext);
      queue.push([hash, plaintext]);
      schedule();
    },
  };
}
