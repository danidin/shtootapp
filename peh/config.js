// The one place clients name ozen's, boris's, ayin's, kis's and meitar's hosts: web, and Android (copied by android/scripts/sync-peh.js).
// `?dev=true` uses a local ozen, boris, ayin, kis and meitar.
const isDev = new URLSearchParams(window.location.search).get('dev') === 'true';
export const OZEN_URL = isDev ? 'http://localhost:4000' : 'https://ozen.shtoot.net';
// Sign-in is boris's (see AUTH.md).
export const AUTH_URL = isDev ? 'http://localhost:4100' : 'https://boris.shtoot.net';
// Photos (see MEDIA.md).
export const MEDIA_URL = isDev ? 'http://localhost:4200' : 'https://ayin.shtoot.net';
// Public keys (see FORWARD.md).
export const KEYS_URL = isDev ? 'http://localhost:4300' : 'https://kis.shtoot.net';
// FCM token registration (see FCM.md).
export const MEITAR_URL = isDev ? 'http://localhost:4400' : 'https://meitar.shtoot.net';
export const GRAPHQL_URL = `${OZEN_URL}/graphql`;
export const GRAPHQL_WS_URL = GRAPHQL_URL.replace(/^http/, 'ws');
