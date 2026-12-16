// The one place clients name ozen's host: web, and Android (copied by android/scripts/sync-peh.js).
// `?dev=true` uses a local ozen.
const isDev = new URLSearchParams(window.location.search).get('dev') === 'true';
export const OZEN_URL = isDev ? 'http://localhost:4000' : 'https://ozen.shtoot.net';
export const GRAPHQL_URL = `${OZEN_URL}/graphql`;
export const GRAPHQL_WS_URL = GRAPHQL_URL.replace(/^http/, 'ws');
