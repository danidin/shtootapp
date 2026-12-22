# boris: the sign-in service

boris owns sign-in. It is the only service that can create a session. Every other
service can only check one, using the public key that boris announces on
Partzoof. ozen goes back to being the shtoots service.

## Today (before boris)

1. The client gets a Google ID token: the Google Sign-In button on the web, the
   GoogleAuth Capacitor plugin on Android.
2. `POST ozen/auth {credential}`: ozen verifies the Google token (signature,
   audience = the web client ID, `email_verified`) and signs an HS256 session
   token `{email, name, picture}`, valid 7 days, with `SESSION_SECRET`.
3. The client keeps it in `localStorage.jwt` and sends it as
   `Authorization: Bearer …` (HTTP) or in the WebSocket `connection_init`
   payload. ozen checks it with the same secret.

The problem: the secret that checks sessions can also create them, and it lives
in ozen.

## Step 1: boris signs, everyone else only checks

```
client ──Google ID token──► POST boris.shtoot.net/auth ─┐
                                                         ▼
                                      boris ── verifies with Google
                                        │      signs EdDSA session (kid in header)
                                        │
            boot: signing-key-published {kid, publicKey}
                                        ▼
                                 Partzoof (shtootapp-events)
                                        ▼
                                      ozen ── keeps public keys by kid,
                                              checks every session locally
```

- **boris** (`boris/`, port 4100)
  - `POST /auth`: the same Google check as before, then signs the session with
    its EdDSA private key (`BORIS_SIGNING_KEY` in `boris/.env`, gitignored and
    copied by `deploy.sh`). The token header carries `kid`, the key's JWK
    thumbprint.
  - On boot it produces `signing-key-published {kid, alg, publicKey}` (a public
    JWK). Re-announcing the same key is harmless: ozen keys them by `kid`.
  - It consumes nothing.
- **ozen**
  - Applies `signing-key-published` like `key-created`. `verifySession`
    picks the public key by the token's `kid` and accepts EdDSA only.
  - Has no `SESSION_SECRET` and no Google library: it cannot create sessions.
  - Serves only after it has read Partzoof up to where it was at boot, so a
    client never meets an ozen that doesn't know boris's key yet. (This also
    closes the "No public key found" window after a deploy.)
  - Never calls boris. If boris is down, nobody can sign in, but existing
    sessions keep working.
- **Routing**: boris has its own host, `boris.shtoot.net` (`AUTH_URL` in
  `peh/config.js`; `?dev=true` uses the local boris on port 4100). Caddy on
  michaelserv serves it next to `ozen.shtoot.net`. Android apps up to
  versionCode 23 still post to `ozen.shtoot.net/auth`, so Caddy sends that path
  to boris too, until no one runs them; then that rule can go.
- **Switchover**: tokens signed with `SESSION_SECRET` stop working when the new
  ozen starts, so everyone signs in once.

### Trust

Anyone who can produce to `shtootapp-events` can announce a signing key, and so
create sessions. That is the same trust every event already has: anyone who can
produce `shtoot-said` can post as anyone. Kafka is reachable only on the compose
network on michaelserv (`michaelserv/partzoof.override.yml`).

### Making the key

```bash
cd boris && npm install && npm run gen-key   # prints BORIS_SIGNING_KEY=...
```

Put that line in `boris/.env`. Changing the key signs everyone out, like changing
`SESSION_SECRET` did. Locally (`docker-compose up`, `NODE_ENV=development`),
boris makes a throwaway key if none is set.

### Deploying

`./deploy.sh michaelserv` builds boris next to ozen and restarts Caddy so it
picks up the `/auth` route. boris announces its key when it starts. ozen only
serves once it has caught up with Partzoof, so it knows the key before the first
client arrives (on the very first deploy the key can arrive a moment after ozen
is up; everyone is signing in again then anyway). Deployed 2026-12-22;
`ozen/.env`, which held only `SESSION_SECRET`, is gone.

## Later steps (not started)

2. **Revocation and refresh**: Log Out calls boris, which produces
   `session-revoked {jti}`. ozen refuses revoked IDs until they expire. Short
   access tokens with a refresh token would end the weekly sign-in. Rotation:
   boris announces a new `kid` and signs with it; old tokens keep working until
   they expire.
3. **The public-key directory**: `POST /key` and `GET /key/:email` (and the
   `key-created` events) move to boris, leaving ozen with only shtoots.
