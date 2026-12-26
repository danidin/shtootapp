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

// The key ozen has for someone now, or null. apiUrl is the GraphQL URL.
export const fetchKey = (apiUrl, email) =>
  fetch(`${apiUrl.replace('/graphql', '')}/key/${encodeURIComponent(email)}`)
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
