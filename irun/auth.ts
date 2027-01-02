// A copy of kis/auth.ts (itself a copy of ayin/auth.ts): services check sessions on their own, with the keys boris
// announces.
import { importJWK, jwtVerify, JWK, KeyLike } from 'jose';

// Session signing keys by kid, from boris's signing-key-published events (see AUTH.md).
// irun can only check sessions; boris alone holds the private key that makes them.
const signingKeys = new Map<string, Promise<KeyLike | Uint8Array>>();

export const addSigningKey = (kid: string, publicKey: JWK) => {
  const key = importJWK(publicKey, 'EdDSA');
  key.catch(err => console.error(`[auth] Bad signing key ${kid}:`, err));
  signingKeys.set(kid, key);
};

export interface SessionUser {
  email: string;
}

// Checks a session token's signature and expiry. Returns its user, or null.
export const verifySession = async (token: string | undefined): Promise<SessionUser | null> => {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, async ({ kid }) => {
      const key = kid ? signingKeys.get(kid) : undefined;
      if (!key) throw new Error('unknown signing key');
      return key;
    }, { algorithms: ['EdDSA'] });
    return typeof payload.email === 'string' ? { email: payload.email } : null;
  } catch {
    return null;
  }
};

// "Bearer <token>" -> "<token>"
export const bearerToken = (header: unknown): string | undefined =>
  typeof header === 'string' ? header.split(' ')[1] : undefined;
