// Version 2 envelopes (see FORWARD.md): a 1:1 shtoot's text encrypted with a new
// AES-256-GCM key, and that key wrapped with RSA-OAEP once for each device key of the
// recipient and of the sender, by key ID. Needs only public keys, so the web and
// Android share it; opening one needs a device's private key (crypto.js, or the
// Android app's CryptoStore).

const toBase64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const fromBase64 = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

// A device key's ID: the first 9 bytes of the SHA-256 of its public key (spki),
// base64, 12 characters. CryptoStore.keyIdOf computes the same.
export async function keyIdOf(publicKeyB64) {
  const hash = await crypto.subtle.digest('SHA-256', fromBase64(publicKeyB64));
  return toBase64(hash.slice(0, 9));
}

const OAEP = { name: 'RSA-OAEP', hash: 'SHA-256' };

// { e2e: 2, iv, ct, keys: { <key ID>: <wrapped AES key> } }
export async function encryptForDevices(text, publicKeys) {
  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(text));
  const raw = await crypto.subtle.exportKey('raw', aesKey);
  const keys = {};
  for (const publicKey of new Set(publicKeys)) {
    const rsa = await crypto.subtle.importKey('spki', fromBase64(publicKey), OAEP, false, ['encrypt']);
    keys[await keyIdOf(publicKey)] = toBase64(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsa, raw));
  }
  return JSON.stringify({ e2e: 2, iv: toBase64(iv), ct: toBase64(ct), keys });
}
