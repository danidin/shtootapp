/**
 * Android replacement for peh/crypto.js.
 *
 * Exports the same names as peh/crypto.js so shtoot-peh.js and shtoot-user.js
 * need no changes, but routes every crypto operation through the
 * `ShtootCrypto` Capacitor plugin (backed by EncryptedSharedPreferences).
 *
 * The plugin keeps the RSA private key in native storage so the
 * FirebaseMessagingService can decrypt E2E 1:1 messages from a killed app —
 * IndexedDB lives inside the WebView origin and is unreachable from the
 * native FCM handler.
 *
 * Conceptual mapping vs peh/crypto.js:
 *   - `privateKey` on web is a Web Crypto CryptoKey. Here it's an opaque
 *     sentinel `{ nativeKey: true, userID }` — never used for direct crypto
 *     by the JS layer.
 *   - `storedKeys.publicKeyB64` carries the SPKI public key for use in
 *     fingerprinting / publishing.
 */

import { makeSig, signDeviceKeyWith, newExportCode, normalizeExportCode, fetchKey } from './identity.js';

const Plugins = window.Capacitor && window.Capacitor.Plugins;
const ShtootCrypto = Plugins && Plugins.ShtootCrypto;

// Cached so decryptMessage(encryptedJson, privateKey) — whose signature doesn't
// carry userID — can route to the right native key. Set during initKeys /
// createNewKey / importKeyBundle.
let activeUserID = null;

// Per-userID cache of the sentinel object (or null if we've checked and there
// is no key). shtoot-peh.js calls getStoredKeys() once per incoming message
// while replaying history, which would otherwise translate to one plugin
// round-trip + EncryptedSharedPreferences hit per shtoot.
const keyCache = new Map();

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

function sentinel(userID, publicKeyB64) {
  return {
    userID,
    publicKeyB64,
    privateKey: { nativeKey: true, userID },
  };
}

export async function getStoredKeys(userID) {
  if (!ShtootCrypto) return null;
  if (keyCache.has(userID)) return keyCache.get(userID);
  const res = await ShtootCrypto.hasKey({ userID });
  if (!res || !res.has) {
    keyCache.set(userID, null);
    return null;
  }
  activeUserID = userID;
  const s = sentinel(userID, res.publicKeyB64);
  keyCache.set(userID, s);
  return s;
}

export async function initKeys(userID, keysUrl) {
  if (!ShtootCrypto) return null;
  const stored = await getStoredKeys(userID);
  if (!stored) return null;
  // Only when kis doesn't already have this key (see peh/crypto.js).
  if (await fetchKey(keysUrl, userID) !== stored.publicKeyB64) await publishPublicKey(userID, keysUrl, stored.publicKeyB64);
  return stored;
}

export async function createNewKey(userID, keysUrl) {
  const { publicKeyB64 } = await ShtootCrypto.createKey({ userID });
  activeUserID = userID;
  const s = sentinel(userID, publicKeyB64);
  keyCache.set(userID, s);
  const res = await publishPublicKey(userID, keysUrl, publicKeyB64);
  // The key is stored; initKeys publishes it after the user signs in again.
  if (res && res.status === 403) throw new Error('unauthorized');
  return s;
}

// recipientB64 is the key this device accepted for the recipient (see IDENTITY.md),
// not simply the one kis has now.
export async function encryptForSpace(text, senderEmail, recipientB64, storedKeys) {
  const { envelope } = await ShtootCrypto.encryptForRecipients({
    userID: senderEmail,
    plaintext: text,
    recipientPubB64: recipientB64,
    senderPubB64: storedKeys.publicKeyB64,
  });
  return envelope;
}

// Version 1 opens with the identity key, version 2 with this device's key (see
// FORWARD.md): CryptoStore picks.
export async function decryptMessage(encryptedJson, _privateKey, forUserID) {
  const userID = forUserID || activeUserID || (_privateKey && _privateKey.userID);
  if (!userID) throw new Error('No active userID for decrypt');
  const { plaintext } = await ShtootCrypto.decryptEnvelope({ userID, envelope: encryptedJson });
  return plaintext;
}

// Returns the shtoot's `sig` field (see identity.js). Native code signs with the
// stored key; identity.js checks the signature before it's sent.
const signer = (storedKeys) => async (data) =>
  (await ShtootCrypto.sign({ userID: storedKeys.userID, data })).signature;

export async function signShtoot(storedKeys, fields) {
  return makeSig(fields, signer(storedKeys), storedKeys.publicKeyB64);
}

export async function signDeviceKey(storedKeys, fields) {
  return signDeviceKeyWith(fields, signer(storedKeys), storedKeys.publicKeyB64);
}

// The public keys of replaced device keys whose grace period (ms) is over.
export async function retiringDeviceKeys(userID, grace) {
  return (await ShtootCrypto.retiringDeviceKeys({ userID, grace })).publicKeys || [];
}

// Deletes those replaced device keys: what was sent to them can't be opened again.
export async function dropDeviceKeys(userID, publicKeys) {
  await ShtootCrypto.dropDeviceKeys({ userID, publicKeys });
}

// The key that encrypts this device's history store (see history.js). CryptoStore
// keeps it, protected by the Keystore; the WebView holds it only in memory, as a
// non-extractable key.
export async function historyKey(userID) {
  const { key } = await ShtootCrypto.historyKey({ userID });
  const raw = Uint8Array.from(atob(key), c => c.charCodeAt(0));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// This device's own encryption key (see FORWARD.md), kept by CryptoStore beside the
// identity key and never exported. Returns { device, publicKeyB64, at }: made if
// there's none, replaced if older than maxAge ms (the old one kept as previous until
// dropDeviceKeys).
export async function ensureDeviceKey(userID, maxAge) {
  const { device, publicKeyB64, at } = await ShtootCrypto.ensureDeviceKey({ userID, maxAge });
  return { device, publicKeyB64, at };
}


export async function exportKeyBundle(storedKeys) {
  const userID = storedKeys && storedKeys.userID;
  if (!userID) throw new Error('storedKeys.userID required for export');
  const pin = newExportCode();
  const { blob } = await ShtootCrypto.exportBundle({ userID, pin: normalizeExportCode(pin) });
  return { blob, pin };
}

export async function importKeyBundle(blob, pin, userID) {
  const { publicKeyB64 } = await ShtootCrypto.importBundle({ userID, blob, pin: normalizeExportCode(pin) });
  activeUserID = userID;
  const s = sentinel(userID, publicKeyB64);
  keyCache.set(userID, s);
  return s;
}
