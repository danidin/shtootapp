import { OAuth2Client } from 'google-auth-library';

export const decodeJwtResponse =(token: string | undefined) => {
  if (!token) return null;
  try {
    const base64Url = token.split('.')[1];
    if (!base64Url) return null;
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(atob(base64).split('').map(function(c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));

    return JSON.parse(jsonPayload);
  } catch (error) {
    console.error("Error decoding JWT:", error);
    return null;
  }
}

// The web client ID: web sign-in and Android's serverClientId both issue ID tokens for it.
const GOOGLE_CLIENT_ID = '569147176090-4t128vkfk1ki84qbf272ghjifbknvaas.apps.googleusercontent.com';
const googleClient = new OAuth2Client();

// Verifies a Google ID token's signature, issuer, audience and expiry.
// Returns its verified email, or null.
export const verifyGoogleEmail = async (token: string | undefined): Promise<string | null> => {
  if (!token) return null;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: token, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    return payload?.email && payload.email_verified ? payload.email : null;
  } catch {
    return null;
  }
};

// atob is not available in node.js by default, so I'm adding a polyfill.
const atob = (b64: string) => Buffer.from(b64, 'base64').toString('binary');