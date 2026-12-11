import { OAuth2Client } from 'google-auth-library';
import { SignJWT, jwtVerify } from 'jose';

// The web client ID: web sign-in and Android's serverClientId both issue ID tokens for it.
const GOOGLE_CLIENT_ID = '569147176090-4t128vkfk1ki84qbf272ghjifbknvaas.apps.googleusercontent.com';
const googleClient = new OAuth2Client();

// Shared by every ozen (OCI and michaelserv), so a session from one works on the other.
// Changing it signs everyone out.
const secret = process.env.SESSION_SECRET;
if (!secret || secret.length < 32) {
  throw new Error('SESSION_SECRET must be set, at least 32 characters');
}
const sessionKey = new TextEncoder().encode(secret);
const SESSION_LIFETIME = '7d';

export interface SessionUser {
  email: string;
}

// Exchanges a Google ID token for an ozen session token, or null if Google's token doesn't verify.
// The session carries name and picture for the profile display; ozen only trusts email.
export const createSession = async (idToken: string | undefined): Promise<string | null> => {
  if (!idToken) return null;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
    const p = ticket.getPayload();
    if (!p?.email || !p.email_verified) return null;
    return await new SignJWT({ email: p.email, name: p.name, picture: p.picture })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime(SESSION_LIFETIME)
      .sign(sessionKey);
  } catch {
    return null;
  }
};

// Checks a session token's signature and expiry. Returns its user, or null.
export const verifySession = async (token: string | undefined): Promise<SessionUser | null> => {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey, { algorithms: ['HS256'] });
    return typeof payload.email === 'string' ? { email: payload.email } : null;
  } catch {
    return null;
  }
};

// "Bearer <token>" -> "<token>"
export const bearerToken = (header: unknown): string | undefined =>
  typeof header === 'string' ? header.split(' ')[1] : undefined;
