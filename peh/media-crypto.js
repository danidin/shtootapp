// Photos in 1:1 spaces are encrypted on the device with their own AES-256-GCM key,
// which travels inside the message's encrypted text, so ayin only ever stores
// ciphertext (see MEDIA.md). This is separate from crypto.js, which the Android app
// replaces with its native version: WebCrypto works the same on the web and in the
// Android WebView.

const toBase64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromBase64 = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

// Returns the ciphertext to upload, and the key and IV to put in the message.
export async function encryptFile(blob) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await blob.arrayBuffer());
  return { data, mk: toBase64(await crypto.subtle.exportKey('raw', key)), miv: toBase64(iv) };
}

export async function decryptFile(data, mk, miv) {
  const key = await crypto.subtle.importKey('raw', fromBase64(mk), { name: 'AES-GCM' }, false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(miv) }, key, data);
}
