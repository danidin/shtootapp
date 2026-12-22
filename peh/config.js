// The one place clients name ozen's host: web, and Android (copied by android/scripts/sync-peh.js).
// `?dev=true` uses a local ozen and boris.
const isDev = new URLSearchParams(window.location.search).get('dev') === 'true';
export const OZEN_URL = isDev ? 'http://localhost:4000' : 'https://ozen.shtoot.net';
// Sign-in is boris's (see AUTH.md). In production Caddy routes ozen.shtoot.net/auth to it.
export const AUTH_URL = isDev ? 'http://localhost:4100' : OZEN_URL;
export const GRAPHQL_URL = `${OZEN_URL}/graphql`;
export const GRAPHQL_WS_URL = GRAPHQL_URL.replace(/^http/, 'ws');
