// The one place clients name the services' hosts: web, and Android (copied by android/scripts/sync-peh.js).
// `?dev=true` uses a local ozen, boris, ayin, kis, meitar and irun.
const isDev = new URLSearchParams(window.location.search).get('dev') === 'true';
// The sites (see CLUSTER.md): michaelserv, then the OCI Micro. Each has an ozen, a boris (sign-in, see AUTH.md), a kis
// (public keys, see FORWARD.md), a meitar (FCM tokens, see FCM.md) and an irun (the game, see GAME.md), all on the one
// Partzoof. The app uses one site at a time, kept in localStorage 'site'; shtoot-peh switches by changing it and
// reloading.
const local = (port) => `http://localhost:${port}`;
export const SITES = isDev
  ? [
    { ozen: local(4000), boris: local(4100), kis: local(4300), meitar: local(4400), irun: local(4500) },
    { ozen: local(5000), boris: local(5100), kis: local(5300), meitar: local(5400), irun: local(5500) },
  ]
  : [
    { ozen: 'https://ozen.shtoot.net', boris: 'https://boris.shtoot.net', kis: 'https://kis.shtoot.net', meitar: 'https://meitar.shtoot.net', irun: 'https://irun.shtoot.net' },
    { ozen: 'https://ozen2.shtoot.net', boris: 'https://boris2.shtoot.net', kis: 'https://kis2.shtoot.net', meitar: 'https://meitar2.shtoot.net', irun: 'https://irun2.shtoot.net' },
  ];
export const SITE = SITES[localStorage.getItem('site')] ? Number(localStorage.getItem('site')) : 0;
export const OZEN_URL = SITES[SITE].ozen;
export const KEYS_URL = SITES[SITE].kis;
export const MEITAR_URL = SITES[SITE].meitar;
export const IRUN_URL = SITES[SITE].irun;
// Photos are files on michaelserv only (see CLUSTER.md), so the same on both sites.
export const MEDIA_URL = isDev ? local(4200) : 'https://ayin.shtoot.net';
export const GRAPHQL_URL = `${OZEN_URL}/graphql`;
export const GRAPHQL_WS_URL = GRAPHQL_URL.replace(/^http/, 'ws');

// Trades Google's ID token for a session token (valid 7 days) at this site's boris, or at the other site's if this
// one doesn't answer: sessions from either boris work on both sites (see AUTH.md). Null when boris refused the token.
// Only the main page checks sites, so without this a device whose site is down couldn't sign in to reach it.
export async function signIn(credential) {
  for (let n = 0; n < SITES.length; n++) {
    let res;
    try {
      res = await fetch(`${SITES[(SITE + n) % SITES.length].boris}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
        signal: AbortSignal.timeout(10000),
      });
    } catch (_) {
      continue;
    }
    if (res.status >= 500) continue; // boris down behind Caddy (502), or failing
    const { token } = res.ok ? await res.json() : {};
    return token || null;
  }
  return null;
}
