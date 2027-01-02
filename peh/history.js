// The local history store (see FORWARD.md and SYNC.md), per user, encrypted with a key
// from crypto.js (historyKey), which differs between the web and Android:
//
// - plain: what this device decrypted each encrypted shtoot to, so history stays
//   readable after the key that opened it is gone, and isn't decrypted again on
//   every load. Found by the SHA-256 of the envelope, so an entry belongs to that
//   exact ciphertext whatever ID it comes with.
// - list: the shtoots themselves, as ozen sent them, in Partzoof order, so the app
//   shows history at once and asks ozen only for what came after.

const DB_NAME = 'shtoot-history';
const PLAIN = 'plain';
const LIST = 'list';

const toBase64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      for (const store of [PLAIN, LIST]) {
        if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store);
      }
    };
    req.onsuccess = () => {
      // Let a newer version of the app upgrade the database without waiting for us.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    // An older app open in another tab holds the old version: go without the store
    // this time rather than wait for that tab to close.
    req.onblocked = () => reject(new Error('history store held by another tab'));
  });
}

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});

const hashOf = async (envelope) =>
  toBase64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(envelope)));

const seal = async (key, text) => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ct: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)) };
};
const unseal = async (key, { iv, ct }) =>
  new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));

// What the list keeps of a shtoot: what ozen sent, before decryption.
export const listed = ({ ID, userID, text, timestamp, space, media, sig, reaction, ref, game }) =>
  ({ ID, userID, text, timestamp, space, media, sig, reaction, ref, game });

// List entries are batches, keyed by the position of their first shtoot, so the
// next position is the last batch's plus its length.
const position = (n) => String(n).padStart(12, '0');
// More batches than this are joined into one when the store is opened.
const MAX_BATCHES = 50;

// Reads userID's store. Returns { list, get, put, saveList, settled }: list is the
// shtoots saved before; get(envelope) resolves to the stored plaintext or undefined;
// put and saveList are written together, a moment later.
export async function openHistory(userID, key) {
  const db = await openDb();
  const prefix = `${userID}|`;
  const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
  const all = async (store) => {
    const tx = db.transaction(store, 'readonly');
    const [ids, rows] = await Promise.all([
      request(tx.objectStore(store).getAllKeys(range)),
      request(tx.objectStore(store).getAll(range)),
    ]);
    return ids.map((id, i) => [id, rows[i]]);
  };
  // Tabs take turns writing the list: each writes what it has past the end.
  const listLock = (run) => navigator.locks ? navigator.locks.request(`shtoot-list-${userID}`, run) : run();

  // Decrypted when asked for, not all at once.
  const plain = new Map((await all(PLAIN)).map(([id, row]) => [id.slice(prefix.length), row]));

  let list = [];
  const batches = await all(LIST);
  for (const [, row] of batches) {
    try {
      list = list.concat(JSON.parse(await unseal(key, row)));
    } catch (_) {
      // Written with a key this device no longer has: everything comes from ozen again.
      list = [];
      break;
    }
  }
  if (batches.length > MAX_BATCHES && list.length) {
    await listLock(async () => {
      const row = { ...await seal(key, JSON.stringify(list)), n: list.length };
      const tx = db.transaction(LIST, 'readwrite');
      tx.objectStore(LIST).delete(range);
      tx.objectStore(LIST).put(row, prefix + position(0));
      await done(tx);
    });
  }

  let queue = [];
  let toList = null;
  let flushing = null;
  let failed = null;

  const flushPlain = async () => {
    const batch = queue;
    queue = [];
    if (!batch.length) return;
    try {
      const rows = await Promise.all(batch.map(async ([hash, plaintext]) => [hash, await seal(key, plaintext)]));
      const tx = db.transaction(PLAIN, 'readwrite');
      for (const [hash, row] of rows) tx.objectStore(PLAIN).put(row, prefix + hash);
      await done(tx);
    } catch (err) {
      // Not stored: forgotten here too, so they're decrypted and stored again later.
      for (const [hash] of batch) plain.delete(hash);
      throw err;
    }
  };

  // The tab's list and what's stored are both the start of the same Partzoof-ordered
  // history, so what's new is what the tab has past the stored length.
  const flushList = async () => {
    const mine = toList;
    toList = null;
    if (!mine) return;
    await listLock(async () => {
      const tx = db.transaction(LIST, 'readonly');
      const cursor = await request(tx.objectStore(LIST).openCursor(range, 'prev'));
      const stored = cursor ? Number(cursor.key.slice(prefix.length)) + cursor.value.n : 0;
      const fresh = mine.slice(stored);
      if (!fresh.length) return;
      const row = { ...await seal(key, JSON.stringify(fresh)), n: fresh.length };
      const wtx = db.transaction(LIST, 'readwrite');
      wtx.objectStore(LIST).put(row, prefix + position(stored));
      await done(wtx);
    });
  };

  const flush = async () => {
    const results = await Promise.allSettled([flushPlain(), flushList()]);
    const err = results.find(r => r.status === 'rejected');
    if (err) {
      failed = err.reason;
      throw err.reason;
    }
  };
  // A history's worth arrives at once on a first load: one write for all.
  const schedule = () => {
    flushing ??= new Promise(r => setTimeout(r, 300)).then(flush)
      .catch(err => console.error('History not stored:', err))
      .finally(() => { flushing = null; if (queue.length || toList) schedule(); });
  };

  return {
    list,
    async get(envelope) {
      const hash = await hashOf(envelope);
      let found = plain.get(hash);
      if (found && typeof found !== 'string') {
        try {
          found = await unseal(key, found);
          plain.set(hash, found);
        } catch (_) {
          // Written with a key this device no longer has: decrypted again from the source.
          plain.delete(hash);
          found = undefined;
        }
      }
      return found;
    },
    async put(envelope, plaintext) {
      const hash = await hashOf(envelope);
      if (plain.get(hash) === plaintext) return;
      plain.set(hash, plaintext);
      queue.push([hash, plaintext]);
      schedule();
    },
    // shtoots: the tab's whole list, in order, as listed() gives them.
    saveList(shtoots) {
      toList = shtoots;
      schedule();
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
  };
}
