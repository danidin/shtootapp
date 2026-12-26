// Proving who wrote a shtoot (see IDENTITY.md). Each shtoot is signed with the
// sender's RSA key, the same one that decrypts, using RSA-PSS. Signing itself is in
// crypto.js (the Android app's version calls native code); this module holds what
// both share and needs only public keys.

const toBase64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromBase64 = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

export const PSS = { name: 'RSA-PSS', saltLength: 32 };
const PSS_KEY = { name: 'RSA-PSS', hash: 'SHA-256' };

// The spelling ozen gives a space (normalizeSpace in ozen/resolvers.ts): members
// sorted and deduplicated. Signatures cover this form, as ozen stores it.
export const normalizeSpace = (space) =>
  [...new Set((space || '').split(',').map(m => m.trim()).filter(Boolean))].sort().join(',');

// The exact text that is signed. ozen chooses a shtoot's ID and time, so the client
// adds its own time and a random nonce.
export const signedText = ({ from, space, text, mediaId, at, n }) =>
  JSON.stringify(['shtoot/1', from, normalizeSpace(space), text, mediaId || '', at, n]);

// Each public key is imported once: history checks the same few keys many times.
const verifyKeys = new Map();

export async function verifySignature(publicKeyB64, data, signatureB64) {
  if (!verifyKeys.has(publicKeyB64)) {
    verifyKeys.set(publicKeyB64, crypto.subtle.importKey('spki', fromBase64(publicKeyB64), PSS_KEY, false, ['verify']));
  }
  return crypto.subtle.verify(PSS, await verifyKeys.get(publicKeyB64), fromBase64(signatureB64), new TextEncoder().encode(data));
}

// Checks a shtoot as ozen delivered it (its text still encrypted, in 1:1) against the
// sender's accepted keys. Returns { status: 'valid', n }, { status: 'bad' } or
// { status: 'unsigned' }. A version this code doesn't know counts as unsigned:
// leaving the signature off would get the same result.
export async function checkShtoot(shtoot, keys) {
  if (!shtoot.sig) return { status: 'unsigned' };
  let sig;
  try { sig = JSON.parse(shtoot.sig); } catch (_) { return { status: 'bad' }; }
  if (sig?.v !== 1) return { status: sig && 'v' in sig ? 'unsigned' : 'bad' };
  if (typeof sig.s !== 'string' || typeof sig.n !== 'string' || typeof sig.at !== 'number') return { status: 'bad' };
  const data = signedText({ from: shtoot.userID, space: shtoot.space, text: shtoot.text, mediaId: shtoot.media?.id, at: sig.at, n: sig.n });
  for (const key of keys) {
    try {
      if (await verifySignature(key, data, sig.s)) return { status: 'valid', n: sig.n };
    } catch (_) {}
  }
  return { status: 'bad' };
}

// The key kis has for someone now, or null. keysUrl is kis's (KEYS_URL in config.js).
export const fetchKey = (keysUrl, email) =>
  fetch(`${keysUrl}/key/${encodeURIComponent(email)}`)
    .then(r => r.ok ? r.json() : {}).then(j => j.publicKey || null).catch(() => null);

// The keys this device has accepted for each sender, per signed-in user: the first one
// seen, and any the user accepted later, the latest last. Earlier keys are kept, so
// older shtoots stay valid after a key change.
const knownKeysItem = (me) => 'known-keys:' + me;

function allKnownKeys(me) {
  try { return JSON.parse(localStorage.getItem(knownKeysItem(me))) || {}; } catch (_) { return {}; }
}

export const knownKeys = (me, email) => allKnownKeys(me)[email] || [];

export function rememberKey(me, email, publicKeyB64) {
  const all = allKnownKeys(me);
  const keys = all[email] || [];
  if (keys[keys.length - 1] === publicKeyB64) return;
  all[email] = [...keys.filter(k => k !== publicKeyB64), publicKeyB64];
  localStorage.setItem(knownKeysItem(me), JSON.stringify(all));
}

// The code two people compare, in person or on a call, to check that no one swapped
// their keys (see IDENTITY.md): 12 groups of 5 digits from both public keys, the same
// whichever of the two computes it. It changes when either key does.
export async function verificationCode(keyA, keyB) {
  const [x, y] = [keyA, keyB].sort();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', new TextEncoder().encode(`shtoot-code/1\n${x}\n${y}`)));
  const groups = [];
  for (let i = 0; i < 12; i++) {
    let v = 0;
    for (let j = 0; j < 5; j++) v = v * 256 + hash[i * 5 + j];
    groups.push(String(v % 100000).padStart(5, '0'));
  }
  return groups;
}

// Returns the shtoot's `sig` field, or null if this device can't sign. `sign` turns
// the signed text into a base64 signature. The signature is checked against our own
// public key before it's sent, so a signing bug sends an unsigned shtoot instead of
// one every reader would flag.
export async function makeSig(fields, sign, publicKeyB64) {
  const at = Date.now();
  const n = toBase64(crypto.getRandomValues(new Uint8Array(16)));
  const data = signedText({ ...fields, at, n });
  try {
    const s = await sign(data);
    if (!await verifySignature(publicKeyB64, data, s)) throw new Error('own signature does not verify');
    return JSON.stringify({ v: 1, at, n, s });
  } catch (err) {
    console.error('Shtoot not signed:', err);
    return null;
  }
}

// Device keys (see FORWARD.md): each device's own encryption key, signed by the
// user's identity key, so clients can take it from kis without asking.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// A device replaces its key every 48 hours and deletes the old one 48 hours later,
// once what was sent to it is in the history store. A device key older than 30 days
// is ignored: a device that hasn't been online for a month drops out by itself.
export const DEVICE_KEY_ROTATION = 48 * HOUR;
export const DEVICE_KEY_GRACE = 48 * HOUR;
export const DEVICE_KEY_LIFETIME = 30 * DAY;

export const deviceKeyStatement = ({ email, device, publicKey, at }) =>
  JSON.stringify(['device-key/1', email, device, publicKey, at]);

// Signs a device key's statement and checks the signature against the identity key.
// Returns the signature, or null if it can't be made.
export async function signDeviceKeyWith(fields, sign, identityKeyB64) {
  const data = deviceKeyStatement(fields);
  try {
    const sig = await sign(data);
    if (!await verifySignature(identityKeyB64, data, sig)) throw new Error('own signature does not verify');
    return sig;
  } catch (err) {
    console.error('Device key not signed:', err);
    return null;
  }
}

// What kis lists for someone: [{ device, publicKey, at, sig }], unchecked.
export const fetchDeviceKeys = (keysUrl, email) =>
  fetch(`${keysUrl}/keys/${encodeURIComponent(email)}`)
    .then(r => r.ok ? r.json() : {}).then(j => Array.isArray(j.devices) ? j.devices : []).catch(() => []);

// The newest time seen for each of someone's devices, per signed-in user, so kis
// can't bring back a key a device has since replaced.
const deviceTimesKey = (me) => `device-key-times:${me}`;
const readDeviceTimes = (me) => {
  try { return JSON.parse(localStorage.getItem(deviceTimesKey(me))) || {}; } catch (_) { return {}; }
};

// The device keys that may be encrypted to: signed by identityKeyB64 (the latest
// identity key this device accepted for email: device keys are for messages to
// come, so a replaced identity key no longer vouches for any), at least as new as
// any seen before for that device, and less than 30 days old.
// Returns [{ device, publicKey, at }].
export async function checkDeviceKeys(me, email, devices, identityKeyB64, now = Date.now()) {
  if (!identityKeyB64) return [];
  const all = readDeviceTimes(me);
  const times = all[email] || {};
  const valid = [];
  for (const d of devices) {
    if (!d || typeof d.device !== 'string' || typeof d.publicKey !== 'string' ||
        typeof d.sig !== 'string' || typeof d.at !== 'number') continue;
    if (d.at < (times[d.device] || 0) || d.at <= now - DEVICE_KEY_LIFETIME) continue;
    let ok = false;
    try { ok = await verifySignature(identityKeyB64, deviceKeyStatement({ email, ...d }), d.sig); } catch (_) {}
    if (!ok) continue;
    times[d.device] = d.at;
    valid.push({ device: d.device, publicKey: d.publicKey, at: d.at });
  }
  all[email] = times;
  localStorage.setItem(deviceTimesKey(me), JSON.stringify(all));
  return valid;
}

// The secret that protects a key export: 16 characters from Crockford's base32 (no
// I, L, O or U), 80 bits, shown in groups of four.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newExportCode() {
  const chars = [...crypto.getRandomValues(new Uint8Array(16))].map(b => CODE_ALPHABET[b % 32]);
  return chars.join('').match(/.{4}/g).join('-');
}

// What the key is derived from: the code without dashes or spaces, in capitals, with
// the letters people mistype for digits mapped back. Old 6-digit PINs pass unchanged.
export const normalizeExportCode = (code) =>
  code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
