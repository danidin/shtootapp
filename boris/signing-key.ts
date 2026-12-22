import { calculateJwkThumbprint, exportJWK, exportPKCS8, generateKeyPair, importPKCS8, JWK, KeyLike } from 'jose';

// The key is kept in boris/.env as the PEM's base64 body on one line: an env file
// can't hold the PEM's line breaks.
export const pemBody = (pem: string) => pem.replace(/-----[^-]+-----|\s/g, '');

export interface SigningKey {
  kid: string;
  privateKey: KeyLike;
  publicKey: JWK;
}

export const loadSigningKey = async (): Promise<SigningKey> => {
  let body = process.env.BORIS_SIGNING_KEY;
  if (!body) {
    if (process.env.NODE_ENV !== 'development') throw new Error('BORIS_SIGNING_KEY must be set (see AUTH.md)');
    // Local development only: sessions end whenever boris restarts.
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    body = pemBody(await exportPKCS8(pair.privateKey));
    console.warn('[boris] No BORIS_SIGNING_KEY: using a throwaway key.');
  }
  const privateKey = await importPKCS8(`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, 'EdDSA');
  // The public half only: kty, crv and x, without the private d.
  const { kty, crv, x } = await exportJWK(privateKey);
  const publicKey = { kty, crv, x };
  return { kid: await calculateJwkThumbprint(publicKey), privateKey, publicKey };
};
