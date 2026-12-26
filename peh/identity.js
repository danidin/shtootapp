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

export async function verifySignature(publicKeyB64, data, signatureB64) {
  const key = await crypto.subtle.importKey('spki', fromBase64(publicKeyB64), PSS_KEY, false, ['verify']);
  return crypto.subtle.verify(PSS, key, fromBase64(signatureB64), new TextEncoder().encode(data));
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
