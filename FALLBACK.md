# michaelserv + OCI, either side can take over

Status: plan, nothing implemented yet.

**Goal:** each side runs its own Kafka and ozen. Clients use michaelserv and fall back to OCI. If either side goes
offline, the other keeps sending and receiving, and the two catch up afterwards.

```
client ─ 1st ─→ api1.shtoot.net ─→ Caddy ─→ ozen ─→ Kafka   (michaelserv)
   │                                                ↑  ↓
   │                                         mirror, over WireGuard
   │                                                ↑  ↓
   └──── 2nd ─→ api.shtoot.net ─→ OCI LB ─→ ozen ─→ Kafka   (OCI)
```

## Design

- **Two independent Kafkas, not one cluster.** A cluster across two sites can't fail over safely without a third site
  for the ZooKeeper majority.
- **Two topics per Kafka:**
  - `shtootapp-events`: events created on this side (the existing topic)
  - `shtootapp-events-remote`: a copy of the other side's `shtootapp-events`

  Only `shtootapp-events` is ever mirrored, so events can't loop.
- **ozen does the mirroring.** A small consumer reads `shtootapp-events` from the other side's Kafka and writes it to the
  local `-remote` topic, keeping key, value and timestamp. It commits its offset only after the write. A repeated event
  is harmless, because ozen already drops shtoots whose ID it has. MirrorMaker would do the same job but adds a JVM on
  each side.
- **ozen reads both local topics** and writes new events only to `shtootapp-events`.
- **`api.shtoot.net` stays on OCI** and michaelserv gets a new name (`api1.shtoot.net`, to be confirmed), so installed
  Android builds keep working.

No data copy is needed: michaelserv starts empty and the mirror brings over the full history.

## Merging the two streams

Today ozen relies on one totally ordered topic. With two, events can arrive out of order:

| Event | Rule |
|---|---|
| `shtoot-said` | Drop known IDs (exists). Keep the list sorted by timestamp, in ozen and in peh |
| `key-created` | The latest timestamp wins, not the last to arrive |
| `fcm-token-registered` / `-removed` | The latest timestamp per email + token wins |

Timestamps come from the side that created the event, so both machines need NTP.

Push notifications need no change: only the ozen that receives the message sends them.

## Steps

1. **ozen merge rules** (table above) and reading the second topic. Safe to deploy on OCI alone, where the second topic is
   empty.
2. **ozen `/health`:** 200 only when local Kafka is reachable, the startup replay is finished, and the mirror has caught
   up or the other side is unreachable. Otherwise 503. Today it always returns 200.
3. **WireGuard:** OCI's ozen VM connects out to michaelserv, and forwards (with NAT) to the partzoof VM.
   - michaelserv → OCI Kafka: `10.0.1.13:9092`, the address it already advertises.
   - OCI → michaelserv Kafka: published and advertised on the tunnel IP only. This replaces `localhost:9092` in
     `michaelserv/partzoof.override.yml`.
4. **ozen mirror,** enabled by `REMOTE_KAFKA_BROKER`. It runs in the background and retries forever, so ozen starts and
   works normally when the other side is down.
5. **michaelserv:** `api1.shtoot.net` in the Caddyfile and as a DNS CNAME to `michaelserv7.duckdns.org`. Set
   `unhealthy_request_count` so Caddy returns 503 when overloaded. Each connected client holds a WebSocket, so this is
   roughly a client limit.
6. **peh:** one shared helper replaces the hardcoded URLs in `shtoot-peh.js`, `shtoot-user.js`,
   `shtoot-space-selector.js` and Android's `native-bridge.js`. It tries michaelserv's `/health` with a 2s timeout, then
   uses OCI. It chooses again on every WebSocket reconnect and after a failed request. A failed send isn't retried
   automatically, because the first attempt may have gone through. Add the file to `sync-peh.js`.
7. **Android:** new version code and Play upload.

Users notice nothing until step 6.

## Test

- **Normal:** a message sent on one side appears live on the other, with exactly one push notification.
- **michaelserv offline:** clients move to OCI and can send. When it returns, it gets the missed messages, in order.
- **OCI offline:** the same, the other way round. Clients on older builds only know OCI, so they are down.
- **Tunnel cut, both sides up:** both keep working separately, then merge when the tunnel returns.
- **Key changed on one side during a cut:** both sides end up with the newer key.

## Limits

- A message accepted just before a side goes offline may not have been mirrored yet. It appears when that side returns,
  and is lost if its disk is gone.
- While the tunnel is cut, users on different sides don't see each other's new messages.
- The mirror is not a full backup: a bad event is copied too.

## To check first

- michaelserv's router can forward 443 (TCP) and one UDP port for WireGuard, and the connection isn't behind CGNAT.
- 443 is free on michaelserv, and it has about 1–1.5 GB of RAM for Kafka and ZooKeeper (pre-checks in `MICHAELSERV.md`).
- The OCI VMs can make outbound UDP connections.

`MICHAELSERV.md` assumes one active target and a manual data copy. Update it once this is in place.

---

# Handoff (2026-12-11)

## Next steps

1. **Fix authentication in ozen** before adding a second public server:
   - `decodeJwtResponse` (`ozen/auth.ts`) only decodes the token. It never checks Google's signature, so a forged token
     with any email is accepted. Verify the signature, issuer and audience (the web client ID).
   - `POST /key` (`ozen/index.ts`) doesn't check the caller at all. The verified email must match the email whose key is
     being set. Both callers must send the token: `peh/crypto.js` and `android/scripts/templates/native-crypto.js`.
   - Plan for existing sessions: Google ID tokens expire after about an hour, and the app keeps one in `localStorage`.
     Enforcing expiry would sign users out hourly unless the token is refreshed or ozen issues its own session token.
   - Installed Android builds that don't send the token to `/key` can't publish keys until updated.
2. Steps 1 and 2 above (merge rules, `/health`). They are safe to deploy on OCI alone.
3. The rest of the steps, once the open questions are answered.

## Open questions

- Is `api1.shtoot.net` OK as michaelserv's name?
- Can michaelserv's router forward TCP 443 and one UDP port?

## Choices already made

- **Kafka and ozen on both sides** was chosen over a single Kafka on OCI, Kafka only on michaelserv, and a one-way backup
  copy. Reason: sending must keep working when either side is offline.
- **No sharding:** it spreads load, but an offline box takes its share of the messages with it.

## TLS

- **michaelserv:** Caddy gets and renews its certificate over 443, once DNS points to the box. Keep the `caddy-data`
  volume. The Caddyfile currently names `api.shtoot.net`; step 5 changes that.
- **OCI:** `api.shtoot.net` still points to the OCI load balancer. Its Let's Encrypt certificate **expires January 5, 2027**
  and is replaced by hand. It is still needed under this plan.

## Android / Play

- The app is on the Play **internal testing** track, and Google sign-in works on the Play-installed app.
- **Version code 5** fixes Hebrew typing by removing `captureInput` from `android/capacitor.config.json`. It was built on
  2026-12-09. Still to confirm: that it was uploaded, and that Hebrew typing and Enter-to-send work on a phone.
- Every upload needs a higher `versionCode` in `android/android/app/build.gradle`, even if the release is discarded.
- The login page shows Google's error code. Code 10 means the app's signing certificate has no matching Android OAuth
  client. Fingerprints (SHA-1) for `net.shtoot.app`:

  | Installed from | SHA-1 |
  |---|---|
  | Play | `37:A4:DC:5E:8C:BD:1E:F9:B1:84:AC:D4:D0:92:E2:B1:5C:AA:2B:A0` |
  | Release build, sideloaded (upload key) | `8F:F7:18:62:C0:42:98:A0:7A:DE:2D:A8:50:01:BF:F5:E1:02:C5:56` (no OAuth client seen for it) |
  | Debug build from the original machine | `B3:4B:B2:90:92:2B:9C:68:35:98:1F:AF:BB:A9:AC:EE:5F:00:0A:77` |

  To read the certificate of any APK: `apksigner verify --print-certs <file>.apk`

## Setting up another machine

These are not in git. Copy them privately, and never commit them:

| What | Needed for |
|---|---|
| `hosts.conf` | `deploy.sh`, `oci-ssh.sh` |
| `ozen/shtootapp-firebase-adminsdk-fbsvc-e2602d4006.json` | push notifications, and deploying ozen |
| `~/.ssh/oci-key`, `~/.ssh/bastion-key`, the key named by `MICHAELSERV_KEY`, and the OCI API config (`~/.oci`) | server access |
| `~/.android/shtoot-upload.jks` and the `SHTOOT_UPLOAD_*` lines in `~/.gradle/gradle.properties` | Play release builds |
| `~/.android/debug.keystore` (optional) | Google sign-in in debug builds; otherwise register the new machine's debug SHA-1 |

Android builds need Node 22, the Android SDK and JDK 21 (`org.gradle.java.home` in `~/.gradle/gradle.properties`, with that
machine's path). Then, in `android/`: `npm install --legacy-peer-deps` and `npm run build:release`.
