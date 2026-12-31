import { PSS, makeSig, signDeviceKeyWith, newExportCode, normalizeExportCode, fetchKey } from './identity.js';
import { keyIdOf } from './envelope.js';

const DB_NAME = 'shtoot-crypto';
const STORE_NAME = 'keys';
const keyId = (userID) => 'keypair-' + userID;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      e.target.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

async function dbGet(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

async function dbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = (e) => reject(e.target.error);
  });
}

function arrayBufferToBase64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

const RSA_PARAMS = {
  name: 'RSA-OAEP',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
};

export async function getStoredKeys(userID) {
  const db = await openDb();
  return dbGet(db, keyId(userID));
}

// The stored key, published if kis doesn't have it. Returns null if no key exists yet.
export async function initKeys(userID, keysUrl) {
  const db = await openDb();
  const stored = await dbGet(db, keyId(userID));
  if (!stored) return null;
  // Only when kis doesn't already have this key: every load (each space switch is one) would otherwise add the
  // same key-created event to Partzoof (see FCM.md).
  if (await fetchKey(keysUrl, userID) !== stored.publicKeyB64) await publishPublicKey(userID, keysUrl, stored.publicKeyB64);
  return stored;
}

// Resolves to the response, or null on a network error. kis answers 403 when the
// sign-in token is missing, expired or for another email.
function publishPublicKey(userID, keysUrl, publicKeyB64) {
  return fetch(`${keysUrl}/key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${localStorage.getItem('jwt')}`,
    },
    body: JSON.stringify({ email: userID, publicKey: publicKeyB64 }),
  }).catch(() => null);
}

// Generates a new key pair, stores it, and publishes it. Call only when the user
// explicitly chooses to start fresh on a new device.
export async function createNewKey(userID, keysUrl) {
  const db = await openDb();
  const keyPair = await crypto.subtle.generateKey(RSA_PARAMS, true, ['encrypt', 'decrypt']);
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const publicKeyB64 = arrayBufferToBase64(spki);
  const stored = { privateKey: keyPair.privateKey, publicKeyB64 };
  await dbPut(db, keyId(userID), stored);
  const res = await publishPublicKey(userID, keysUrl, publicKeyB64);
  // The key is stored; initKeys publishes it after the user signs in again.
  if (res && res.status === 403) throw new Error('unauthorized');
  return stored;
}

async function importPublicKey(b64) {
  return crypto.subtle.importKey(
    'spki',
    base64ToArrayBuffer(b64),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  );
}

async function rsaEncrypt(publicKey, data) {
  return arrayBufferToBase64(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, data));
}

// recipientB64 is the key this device accepted for the recipient (see IDENTITY.md),
// not simply the one kis has now.
export async function encryptForSpace(text, senderEmail, recipientB64, storedKeys) {
  const recipientPubKey = await importPublicKey(recipientB64);
  const senderPubKey = await importPublicKey(storedKeys.publicKeyB64);

  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoder.encode(text));
  const rawAes = await crypto.subtle.exportKey('raw', aesKey);

  const [encryptedKey, senderKey] = await Promise.all([
    rsaEncrypt(recipientPubKey, rawAes),
    rsaEncrypt(senderPubKey, rawAes),
  ]);

  return JSON.stringify({
    e2e: 1,
    key: encryptedKey,
    senderKey,
    iv: arrayBufferToBase64(iv.buffer),
    ct: arrayBufferToBase64(ct),
  });
}

// The RSA-PSS copy of each stored private key, for signing. Web Crypto ties a key to
// one algorithm, so the RSA-OAEP key is exported and imported again. Keys made before
// export support can't be exported, and can't sign (null).
const signingKeys = new WeakMap();

function signingKey(storedKeys) {
  if (!signingKeys.has(storedKeys)) {
    signingKeys.set(storedKeys, crypto.subtle.exportKey('pkcs8', storedKeys.privateKey)
      .then(pkcs8 => crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']))
      .catch(() => null));
  }
  return signingKeys.get(storedKeys);
}

// A function that signs text with the identity key, or null if this key can't sign.
async function signer(storedKeys) {
  const key = await signingKey(storedKeys);
  return key && (async (data) =>
    arrayBufferToBase64(await crypto.subtle.sign(PSS, key, new TextEncoder().encode(data))));
}

// Returns the shtoot's `sig` field (see identity.js), or null if this key can't sign.
export async function signShtoot(storedKeys, fields) {
  const sign = await signer(storedKeys);
  return sign && makeSig(fields, sign, storedKeys.publicKeyB64);
}

// Returns the signature of a device key's statement (see identity.js), or null.
export async function signDeviceKey(storedKeys, fields) {
  const sign = await signer(storedKeys);
  return sign && signDeviceKeyWith(fields, sign, storedKeys.publicKeyB64);
}

// This device's own encryption key (see FORWARD.md): made here and never exported,
// unlike the identity key. The record holds the current key and the keys it replaced
// that aren't deleted yet: { device, privateKey, publicKeyB64, at, previous:
// [{ privateKey, publicKeyB64, replacedAt }] }. Tabs take turns with it.
const deviceKeyId = (userID) => 'device-' + userID;

function withDeviceRecord(userID, change) {
  const run = async () => {
    const db = await openDb();
    const rec = await dbGet(db, deviceKeyId(userID));
    const next = await change(rec);
    if (next !== rec) {
      await dbPut(db, deviceKeyId(userID), next);
      deviceKeys.delete(userID);
    }
    return next;
  };
  return navigator.locks ? navigator.locks.request(deviceKeyId(userID), run) : run();
}

async function newDeviceKeyPair() {
  const keyPair = await crypto.subtle.generateKey(RSA_PARAMS, false, ['encrypt', 'decrypt']);
  return {
    privateKey: keyPair.privateKey,
    publicKeyB64: arrayBufferToBase64(await crypto.subtle.exportKey('spki', keyPair.publicKey)),
    at: Date.now(),
  };
}

// Returns { device, publicKeyB64, at }: the key is made if there's none, and replaced
// if it is older than maxAge ms. The replaced key is kept as previous until
// dropDeviceKeys deletes it.
export async function ensureDeviceKey(userID, maxAge) {
  const rec = await withDeviceRecord(userID, async (rec) => {
    if (!rec) {
      return { device: arrayBufferToBase64(crypto.getRandomValues(new Uint8Array(16)).buffer), ...await newDeviceKeyPair(), previous: [] };
    }
    if (Date.now() - rec.at <= maxAge) return rec;
    const old = { privateKey: rec.privateKey, publicKeyB64: rec.publicKeyB64, replacedAt: Date.now() };
    return { ...rec, ...await newDeviceKeyPair(), previous: [...(rec.previous || []), old] };
  });
  return { device: rec.device, publicKeyB64: rec.publicKeyB64, at: rec.at };
}

// The public keys of replaced device keys whose grace period (ms) is over.
export async function retiringDeviceKeys(userID, grace) {
  const rec = await openDb().then(db => dbGet(db, deviceKeyId(userID)));
  return (rec?.previous || []).filter(p => Date.now() - p.replacedAt > grace).map(p => p.publicKeyB64);
}

// Deletes those replaced device keys: what was sent to them can't be opened again.
export async function dropDeviceKeys(userID, publicKeys) {
  await withDeviceRecord(userID, async (rec) => rec && {
    ...rec, previous: (rec.previous || []).filter(p => !publicKeys.includes(p.publicKeyB64)),
  });
}


async function derivePinKey(pin, salt) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function exportKeyBundle(storedKeys) {
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', storedKeys.privateKey);
  const pin = newExportCode();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pinKey = await derivePinKey(normalizeExportCode(pin), salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, pinKey, pkcs8);
  const bundle = {
    salt: arrayBufferToBase64(salt.buffer),
    iv: arrayBufferToBase64(iv.buffer),
    ct: arrayBufferToBase64(ct),
    pub: storedKeys.publicKeyB64,
  };
  return { blob: btoa(JSON.stringify(bundle)), pin };
}

export async function importKeyBundle(blob, pin, userID) {
  const { salt, iv, ct, pub } = JSON.parse(atob(blob));
  const pinKey = await derivePinKey(normalizeExportCode(pin), base64ToArrayBuffer(salt));
  const pkcs8 = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToArrayBuffer(iv) },
    pinKey,
    base64ToArrayBuffer(ct)
  );
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', pkcs8,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    true,
    ['decrypt']
  );
  const stored = { privateKey, publicKeyB64: pub };
  const db = await openDb();
  await dbPut(db, keyId(userID), stored);
  return stored;
}

// The key that encrypts this device's history store (see history.js): made here and
// never exported. Tabs take turns, so two tabs opened at once don't make two.
export async function historyKey(userID) {
  const id = 'history-' + userID;
  const run = async () => {
    const db = await openDb();
    let key = await dbGet(db, id);
    if (!key) {
      key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await dbPut(db, id, key);
    }
    return key;
  };
  return navigator.locks ? navigator.locks.request(id, run) : run();
}

// This device's keys for userID, current and previous, with their key IDs, looked up
// once (again after they change).
const deviceKeys = new Map();
function deviceKeyFor(userID) {
  if (!deviceKeys.has(userID)) {
    const found = openDb().then(db => dbGet(db, deviceKeyId(userID))).then(async rec =>
      rec && Promise.all([rec, ...(rec.previous || [])].map(async k =>
        ({ privateKey: k.privateKey, id: await keyIdOf(k.publicKeyB64) }))));
    deviceKeys.set(userID, found);
    // None yet: look again next time, once ensureDeviceKey has made it.
    found.then(d => { if (!d) deviceKeys.delete(userID); }, () => deviceKeys.delete(userID));
  }
  return deviceKeys.get(userID);
}

// Version 1 opens with the identity key (privateKey); version 2 with one of this
// device's keys for userID, current or previous (see FORWARD.md).
export async function decryptMessage(encryptedJson, privateKey, userID) {
  const env = JSON.parse(encryptedJson);
  const { iv, ct } = env;
  let tries = [[privateKey, env.key], [privateKey, env.senderKey]];
  if (env.e2e === 2) {
    const keys = userID && await deviceKeyFor(userID);
    if (!keys) throw new Error('No device key');
    tries = keys.map(k => [k.privateKey, env.keys && env.keys[k.id]]);
  }

  let rawAes;
  for (const [key, encKey] of tries) {
    if (!encKey) continue;
    try {
      rawAes = await crypto.subtle.decrypt(
        { name: 'RSA-OAEP' },
        key,
        base64ToArrayBuffer(encKey)
      );
      break;
    } catch (_) {}
  }
  if (!rawAes) throw new Error('Could not decrypt AES key');

  const aesKey = await crypto.subtle.importKey('raw', rawAes, { name: 'AES-GCM' }, false, ['decrypt']);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToArrayBuffer(iv) },
    aesKey,
    base64ToArrayBuffer(ct)
  );
  return new TextDecoder().decode(plainBuf);
}
