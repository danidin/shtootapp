// The one place clients name ozen's, boris's and ayin's hosts: web, and Android (copied by android/scripts/sync-peh.js).
// `?dev=true` uses a local ozen, boris and ayin.
const isDev = new URLSearchParams(window.location.search).get('dev') === 'true';
export const OZEN_URL = isDev ? 'http://localhost:4000' : 'https://ozen.shtoot.net';
// Sign-in is boris's (see AUTH.md).
export const AUTH_URL = isDev ? 'http://localhost:4100' : 'https://boris.shtoot.net';
// Photos (see MEDIA.md).
export const MEDIA_URL = isDev ? 'http://localhost:4200' : 'https://ayin.shtoot.net';
export const GRAPHQL_URL = `${OZEN_URL}/graphql`;
export const GRAPHQL_WS_URL = GRAPHQL_URL.replace(/^http/, 'ws');
