# Moving Shtoot to michaelserv

Status (2026-12-16): plan. The box setup below was written 2025-11 and is not deployed or verified.

## Principles

- Shtoot is event-based microservices. **Partzoof (Kafka) is the one source of truth**; every service derives its state
  from Partzoof events and writes by sending events.
- **ozen is the shtoots service** (CRUD, backup, RBAC for shtoots).
- **meitar is the notifications service.** It consumes `shtoot-said` and `fcm-token-*` events and sends FCM pushes. It
  has no inbound port.
- **Where Partzoof runs, and how many brokers it has, is Partzoof's own concern.** Services only know its address. No
  service merges logs or replicates data. (An earlier plan, two Kafkas merged inside ozen, was dropped for breaking this.)

## Why michaelserv

Bigger than OCI's free tier, fully under our control, free. The weak point is home internet: while it's down, Shtoot is
down. If that turns out to hurt, see "Later" below.

## Step 1: everything on michaelserv

```
client ─→ api.shtoot.net (CNAME michaelserv7.duckdns.org) ─→ Caddy :443 ─→ ozen:4000 ─→ kafka:29092
                                                             └──────────── michaelserv7, one compose project ─┘
```

Caddy replaces the OCI load balancer as the public front: TLS (Let's Encrypt, auto-renewed) and reverse proxy. Kafka,
ZooKeeper and ozen publish no host ports. The OCI VMs and load balancer stay as they are until the move is confirmed,
then can be retired.

### How it's built

`partzoof/docker-compose.yml`, `ozen/docker-compose.yml` and `meitar/docker-compose.yml` are unchanged and still drive the
OCI deploys.
`michaelserv/docker-compose.yml` `include:`s each of them, plus a small override file merged on top:

| File | Purpose |
|------|---------|
| `michaelserv/docker-compose.yml` | Includes partzoof, ozen and meitar together with their overrides, and adds Caddy (the only service that publishes a port: 443. Host port 80 is taken on the box) |
| `michaelserv/partzoof.override.yml` | `ports: !reset []` on ZooKeeper and Kafka, and advertises EXTERNAL as `localhost` |
| `michaelserv/ozen.override.yml` | `ports: !reset []`, `KAFKA_BROKER=kafka:29092`, `OZEN_HOST=api.shtoot.net` |
| `michaelserv/meitar.override.yml` | `KAFKA_BROKER=kafka:29092` |
| `michaelserv/Caddyfile` | `api.shtoot.net { reverse_proxy ozen:4000 }`, with Let's Encrypt validated over 443 only (TLS-ALPN-01, `disable_http_challenge`). There is no HTTP→HTTPS redirect, which is fine because clients only use `https`/`wss` |

`!reset` is needed because Compose otherwise *appends* override `ports:` to the base file's list. Without it, Kafka
(9092), ZooKeeper (2181) and ozen (4000) would be exposed on the home box. The containers reach each other over the
project network (`kafka:29092`, `ozen:4000`). `include` resolves each base file relative to its own folder, so
`build: .` and the Firebase SA mount in `meitar/` still work.

To check the merged result, run `cd michaelserv && docker compose config`. This needs Compose 2.24 or newer. It must show
`SESSION_SECRET` (from `ozen/.env`); ozen refuses to start without it.

### `deploy.sh`

`./deploy.sh michaelserv` copies `ozen/` (including the gitignored `.env`), `meitar/` (including the gitignored Firebase SA
file), `partzoof/` and `michaelserv/` to `~/shtoot/` on the box over one SSH connection, then runs `docker compose up -d --build` in
`~/shtoot/michaelserv`. The SSH details are in `hosts.conf` (gitignored): `MICHAELSERV_SSH`, `MICHAELSERV_PORT` and
`MICHAELSERV_KEY`. The box asks for an authenticator code per login, so one prompt per deploy.

For a shell on the box: `ssh -p 2222 -i ~/.ssh/michael michaelmedia@michaelserv7.duckdns.org`.

### Pre-checks on michaelserv7 (not verified yet)

1. **Docker:** Compose **≥ 2.24**, `michaelmedia` in the `docker` group, docker enabled at boot.
2. **RAM/disk:** Kafka and ZooKeeper need about 1–1.5 GB. If short, set `KAFKA_HEAP_OPTS=-Xmx512m -Xms512m`.
3. **Port 443 free** on the box (`ss -tlnp`). If another proxy already holds it, drop the `caddy` service and route
   `api.shtoot.net` to `127.0.0.1:4000` in that proxy (ozen would then need a host port).
4. **Router:** TCP 443 forwarded to the box; the connection isn't behind CGNAT (the router's WAN IP equals what
   `curl ifconfig.me` shows); the DuckDNS updater is running.
5. **TLS dry-run from outside:** temporarily add `michaelserv7.duckdns.org { respond "ok" }` to the Caddyfile, deploy,
   and `curl https://michaelserv7.duckdns.org` from a phone off Wi-Fi. This proves 443, the router and Let's Encrypt
   before any user traffic moves.

### DNS (GoDaddy, zone `shtoot.net`)

| When | Type | Name | Value | TTL |
|---|---|---|---|---|
| Today: leave as is | A | `api` | the OCI load balancer's IP | lower it to 600 s at least a day before the move |
| At the move (step 7 below) | **CNAME** | `api` | `michaelserv7.duckdns.org` | 600 s |

Replace the A record with the CNAME (a name can't have both). Don't add it early: clients would reach michaelserv
before the data is there. A CNAME rather than an A record because the home IP can change; DuckDNS follows it, and
`api.shtoot.net` follows DuckDNS. `shtoot.net` itself (the web frontend on GitHub Pages) is untouched.

Caddy requests the `api.shtoot.net` certificate only once the CNAME resolves to the box, so expect up to a few minutes of
TLS errors right after the switch.

### The move (OCI → michaelserv)

The `shtootapp-events` topic is the whole database: retention is infinite and ozen replays it on startup. Copying the
Kafka volumes moves it exactly, offsets and timestamps included.

| | compose project | Volumes |
|---|---|---|
| OCI partzoof VM | `partzoof` | `partzoof_kafka-data`, `partzoof_zookeeper-data` (confirm with `docker volume ls`) |
| michaelserv | `michaelserv` | `michaelserv_kafka-data`, `michaelserv_zookeeper-data` |

1. **A day before:** lower the `api` record's TTL to 600 s. Pass the pre-checks.
2. **Create the volumes on michaelserv:** `./deploy.sh michaelserv`, then `docker compose stop` there.
3. **Freeze OCI** (downtime starts): stop ozen and meitar, then Kafka and ZooKeeper.
4. **Dump each OCI volume:** `docker run --rm -v <vol>:/v -v ~/:/b alpine tar czf /b/<vol>.tgz -C /v .`
5. **Copy** the tarballs to michaelserv through the laptop (OCI via the bastion tunnel, michaelserv via `scp -P 2222`).
6. **Restore each on michaelserv:**
   `docker run --rm -v <vol>:/v -v ~/:/b alpine sh -c 'rm -rf /v/* && tar xzf /b/<vol>.tgz -C /v'`
   The Confluent images run as uid 1000, so check ownership with `ls -ln`. Copy ZooKeeper too: Kafka's cluster ID in
   `meta.properties` has to match it.
7. **Start michaelserv** (`docker compose up -d`), check `docker compose exec ozen wget -qO- localhost:4000/key/<known
   email>` returns a key, then **switch DNS** (table above).
8. **Smoke test:** web and Android log in, history loads, a 1:1 E2E message decrypts, a push notification arrives.

**Rollback:** leave OCI's volumes untouched. To go back, point `api` back to the A record and start OCI again; anything
posted on michaelserv in between exists only there (copy michaelserv's volumes back the same way to keep it).

**Deadline:** the OCI load balancer's certificate expires **2027-01-05** and is replaced by hand. Move before then, or
renew it once more.

## Later, only if home outages hurt

- **Partzoof as a three-node Kafka cluster** on michaelserv and the two OCI VMs. If home goes down, the OCI nodes are
  still a majority and keep accepting writes. Needs encrypted Kafka traffic between home and OCI, and enough RAM on the
  ozen VM for a broker. Services only get a longer broker list.
- **More ozen instances** (on OCI too) behind Caddy (`reverse_proxy` with several upstreams). Each rebuilds its state
  from Partzoof and serves live events to its own WebSocket clients, so no code changes.

Neither changes any service, and step 1 doesn't block either.

## Open questions

- **Backups:** nothing backs up the Kafka volume today, and after the move it lives on one home disk. A nightly tar
  copied off-box (e.g. to the OCI partzoof VM) would cover it until the cluster above exists.
- **Shared box?** Is michaelserv7 shared with other services? That decides pre-check 3.

## meitar on OCI (not deployed yet)

meitar runs on the ozen VM in `~/meitar`: `./deploy.sh meitar`. Deploy ozen and meitar back to back (`./deploy.sh ozen
&& ./deploy.sh meitar`): the new ozen no longer pushes, and meitar only pushes shtoots said after it started, so pushes
are missing between the two. `./deploy.sh all` now includes meitar.

meitar replays the whole topic on every boot to rebuild the FCM tokens, and pushes only shtoots past the topic's end at
boot. Shtoots said while it's down or restarting get no push (they still show up in the app).

## Doesn't fit yet (not urgent)

- Clients still register and unregister FCM tokens through ozen's GraphQL (`registerFcmToken`, `unregisterFcmToken`).
  ozen only turns them into events and keeps no tokens, but the endpoint belongs in meitar. Moving it needs session
  checks in meitar, a Caddy route, and client changes (web and an Android release).
- Public keys live in ozen, though they aren't shtoots. Sign-in (`/auth`) too.

---

# Handoff

## Authentication (deployed by 2026-12-15)

- Sign-in sends Google's ID token to `POST /auth`. ozen verifies it once and returns its own session token, valid 7 days
  (`ozen/auth.ts`). GraphQL, the WebSocket and `POST /key` accept only that token; `/key` also requires the session's
  email to match. `createShtoot` takes the sender from the session.
- Every rejection is a plain 403 (GraphQL: `UNAUTHENTICATED`, WebSocket: close code 4403), which sends the client back to
  login.
- `SESSION_SECRET` lives in `ozen/.env` (gitignored, copied by `deploy.sh`). Changing it signs everyone out, which is
  also how to revoke stolen sessions.

## Android / Play

- The app is on the Play **internal testing** track, and Google sign-in works on the Play-installed app.
- **Version code 5** fixes Hebrew typing by removing `captureInput` from `android/capacitor.config.json`. Built
  2026-12-09. Still to confirm: uploaded, and Hebrew typing and Enter-to-send work on a phone.
- Every upload needs a higher `versionCode` in `android/android/app/build.gradle`, even if the release is discarded.
- The app uses `api.shtoot.net`, so the move needs no new build.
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
| `ozen/.env` (`SESSION_SECRET`) | deploying ozen |
| `meitar/shtootapp-firebase-adminsdk-fbsvc-e2602d4006.json` | push notifications, and deploying meitar |
| `~/.ssh/oci-key`, `~/.ssh/bastion-key`, the key named by `MICHAELSERV_KEY`, and the OCI API config (`~/.oci`) | server access |
| `~/.android/shtoot-upload.jks` and the `SHTOOT_UPLOAD_*` lines in `~/.gradle/gradle.properties` | Play release builds |
| `~/.android/debug.keystore` (optional) | Google sign-in in debug builds; otherwise register the new machine's debug SHA-1 |

Android builds need Node 22, the Android SDK and JDK 21 (`org.gradle.java.home` in `~/.gradle/gradle.properties`, with that
machine's path). Then, in `android/`: `npm install --legacy-peer-deps` and `npm run build:release`.
