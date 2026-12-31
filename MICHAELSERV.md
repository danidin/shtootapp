# Moving Shtoot to michaelserv

Status (2026-12-16): moved. Clients use `ozen.shtoot.net` on michaelserv; OCI is stopped, its data untouched.

> Since `CLUSTER.md` step 5, Partzoof is a three-node cluster and michaelserv runs node 1 as its own compose project.
> `partzoof/docker-compose.yml`, `partzoof.override.yml` and `meitar.override.yml` below are gone.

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
client ─→ ozen.shtoot.net (CNAME michaelserv7.duckdns.org) ─→ Caddy :443 ─→ ozen:4000 ─→ kafka:29092
                                                              └──────────── michaelserv7, one compose project ─┘
```

Caddy replaces the OCI load balancer as the public front: TLS (Let's Encrypt, auto-renewed) and reverse proxy. Kafka,
ZooKeeper and ozen publish no host ports. The OCI VMs and load balancer stay as they are until the move is confirmed,
then can be retired.

### How it's built

`partzoof/docker-compose.yml`, `ozen/docker-compose.yml` and `meitar/docker-compose.yml` are unchanged and still drive the
OCI deploys.
`michaelserv/docker-compose.yml` `include:`s each of them, plus a small override file merged on top. The box's public
hostname is set once, as `OZEN_HOST` in `michaelserv/.env` (committed: it holds no secrets), and read by Caddy and ozen:

| File | Purpose |
|------|---------|
| `michaelserv/docker-compose.yml` | Includes partzoof, ozen and meitar together with their overrides, and adds Caddy (the only service that publishes a port: 443. Host port 80 is taken on the box) |
| `michaelserv/partzoof.override.yml` | `ports: !reset []` on ZooKeeper and Kafka, and advertises EXTERNAL as `localhost` |
| `michaelserv/.env` | `OZEN_HOST=ozen.shtoot.net`. Compose reads it for the whole project, included files too |
| `michaelserv/ozen.override.yml` | `ports: !reset []`, `KAFKA_BROKER=kafka:29092`, `OZEN_HOST` from `.env` |
| `michaelserv/meitar.override.yml` | `KAFKA_BROKER=kafka:29092` |
| `michaelserv/Caddyfile` | `{$OZEN_HOST} { reverse_proxy ozen:4000 }` (Caddy gets `OZEN_HOST` from the compose file), with Let's Encrypt validated over 443 only (TLS-ALPN-01, `disable_http_challenge`). There is no HTTP→HTTPS redirect, which is fine because clients only use `https`/`wss` |

`!reset` is needed because Compose otherwise *appends* override `ports:` to the base file's list. Without it, Kafka
(9092), ZooKeeper (2181) and ozen (4000) would be exposed on the home box. The containers reach each other over the
project network (`kafka:29092`, `ozen:4000`). `include` resolves each base file relative to its own folder, so
`build: .` and the Firebase SA mount in `meitar/` still work.

To check the merged result, run `cd michaelserv && docker compose config`. This needs Compose 2.24 or newer. It must show
`BORIS_SIGNING_KEY` (from `boris/.env`); boris refuses to start without it.

### `deploy.sh`

`./deploy.sh michaelserv` copies `ozen/` (including the gitignored `.env`), `meitar/` (including the gitignored Firebase SA
file), `partzoof/` and `michaelserv/` to `~/shtoot/` on the box over one SSH connection, then runs `docker compose up -d --build` in
`~/shtoot/michaelserv`. The SSH details are in `hosts.conf` (gitignored): `MICHAELSERV_SSH`, `MICHAELSERV_PORT` and
`MICHAELSERV_KEY`. The box asks for an authenticator code per login, so one prompt per deploy.

For a shell on the box: `ssh -p 2222 -i ~/.ssh/michael michaelmedia@michaelserv7.duckdns.org`.

### Pre-checks on michaelserv7 (passed 2026-12-16: the deploy came up and `https://ozen.shtoot.net/health` answered from outside with a Let's Encrypt cert)

1. **Docker:** Compose **≥ 2.24**, `michaelmedia` in the `docker` group, docker enabled at boot.
2. **RAM/disk:** Kafka and ZooKeeper need about 1–1.5 GB. If short, set `KAFKA_HEAP_OPTS=-Xmx512m -Xms512m`.
3. **Port 443 free** on the box (`ss -tlnp`). If another proxy already holds it, drop the `caddy` service and route
   `ozen.shtoot.net` to `127.0.0.1:4000` in that proxy (ozen would then need a host port).
4. **Router:** TCP 443 forwarded to the box; the connection isn't behind CGNAT (the router's WAN IP equals what
   `curl ifconfig.me` shows); the DuckDNS updater is running.
5. **TLS dry-run from outside:** temporarily add `michaelserv7.duckdns.org { respond "ok" }` to the Caddyfile, deploy,
   and `curl https://michaelserv7.duckdns.org` from a phone off Wi-Fi. This proves 443, the router and Let's Encrypt
   before any user traffic moves.

### DNS (GoDaddy, zone `shtoot.net`)

| Type | Name | Value | TTL |
|---|---|---|---|
| CNAME | `ozen` | `michaelserv7.duckdns.org` | 600 s |

A CNAME rather than an A record because the home IP can change; DuckDNS follows it, and `ozen.shtoot.net` follows
DuckDNS. `api` stays an A record to the OCI load balancer, and `shtoot.net` itself (the web frontend on GitHub Pages) is
untouched. Caddy requests the `ozen.shtoot.net` certificate once the CNAME resolves to the box.

**Until the move, michaelserv is a separate instance with its own, empty Kafka.** Clients (peh, Android) still use
`api.shtoot.net`, which is OCI, so nothing reaches michaelserv except what you send it by hand. Clients move to
`ozen.shtoot.net` at the move (step 7 below).

### The move (OCI → michaelserv)

The `shtootapp-events` topic is the whole database: retention is infinite and ozen replays it on startup. Copying
Kafka's and ZooKeeper's data moves it exactly, offsets, timestamps and cluster ID included.

**Copy from the containers, not the named volumes.** The ZooKeeper image declares its own volumes for
`/var/lib/zookeeper/data` and `/var/lib/zookeeper/log`, so its real data sits in unnamed volumes inside the named
`zookeeper-data` one. `docker run --volumes-from <container>` sees every volume the container uses. (Done this way on
2026-12-16, rehearsed locally first.)

1. **Before:** pass the pre-checks, and build the Android release with `OZEN_URL` set to `https://ozen.shtoot.net` (locally,
   not pushed: a push to `master` moves the web app) and a higher `versionCode`. Don't upload it yet: before the move it
   would reach the empty michaelserv.
2. **Freeze OCI** (downtime starts): `docker compose stop` in `~/ozen` and `~/meitar` on the ozen VM, then in
   `~/partzoof` on the partzoof VM.
3. **Copy to the laptop**, streamed over the bastion (no files left on the VM):
   `docker run --rm --volumes-from partzoof-kafka-1 alpine tar czf - -C /var/lib/kafka/data .` > `kafka-data.tgz`, and
   `docker run --rm --volumes-from partzoof-zookeeper-1 alpine tar czf - -C /var/lib/zookeeper .` > `zookeeper.tgz`.
   Then `scp -P 2222` both to michaelserv's home folder.
4. **Restore on michaelserv:** `docker compose stop` in `~/shtoot/michaelserv`, then
   `docker run --rm --volumes-from michaelserv-kafka-1 -v ~/:/b:ro alpine sh -c 'rm -rf /var/lib/kafka/data/* /var/lib/kafka/data/.[!.]* ; tar xzf /b/kafka-data.tgz -C /var/lib/kafka/data'`
   and
   `docker run --rm --volumes-from michaelserv-zookeeper-1 -v ~/:/b:ro alpine sh -c 'rm -rf /var/lib/zookeeper/data/* /var/lib/zookeeper/log/* ; tar xzf /b/zookeeper.tgz -C /var/lib/zookeeper'`.
   Ownership (uid 1000) comes through.
5. **Start michaelserv** (`docker compose up -d`). Check that event counts per key match OCI's
   (`kafka-console-consumer --from-beginning --property print.key=true`) and that `docker compose exec ozen wget -qO- localhost:4000/key/<known
   email>` returns a key, then **switch clients**. Clients name the host in one place, `peh/config.js` (`OZEN_URL`),
   which Android copies in `android/scripts/sync-peh.js`:
   - Set `OZEN_URL` in `peh/config.js` to `https://ozen.shtoot.net` and push to `master` (the web app on GitHub Pages).
   - Upload the Android release built with it (step 1).
   - `api` stays on OCI and is not repointed. Installed Android builds older than that release keep talking to the
     frozen OCI ozen, so they stop working until updated. Retire `api` with the OCI VMs.
6. **Smoke test:** web and Android log in, history loads, a 1:1 E2E message decrypts, a push notification arrives.

**Rollback:** leave OCI's volumes untouched. To go back, set `OZEN_URL` back to `https://api.shtoot.net` (and release
Android again), and start OCI again; anything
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
  copied off-box (e.g. to the OCI partzoof VM) would cover it until the cluster above exists. The same goes for ayin's
  `ayin-media` volume (the photos): Partzoof only records that a photo exists, so losing the volume loses the photos.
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

## Authentication (moved to boris on 2026-12-22, see AUTH.md)

- Sign-in sends Google's ID token to `POST boris.shtoot.net/auth`. boris verifies it once and returns a session token,
  valid 7 days, signed with its private key. ozen checks sessions with the public key boris announces on Partzoof
  (`ozen/auth.ts`). GraphQL, the WebSocket and `POST /key` accept only that token; `/key` also requires the session's
  email to match. `createShtoot` takes the sender from the session.
- Every rejection is a plain 403 (GraphQL: `UNAUTHENTICATED`, WebSocket: close code 4403), which sends the client back to
  login.
- `BORIS_SIGNING_KEY` lives in `boris/.env` (gitignored, copied by `deploy.sh`). Changing it signs everyone out, which
  is also how to revoke stolen sessions.

## Android / Play

- The app is on the Play **internal testing** track, and Google sign-in works on the Play-installed app.
- **Version code 5** fixes Hebrew typing by removing `captureInput` from `android/capacitor.config.json`. Built
  2026-12-09. Still to confirm: uploaded, and Hebrew typing and Enter-to-send work on a phone.
- Every upload needs a higher `versionCode` in `android/android/app/build.gradle`, even if the release is discarded.
- The app uses the host in `peh/config.js` (`api.shtoot.net` until the move). The move needs a new release with
  `ozen.shtoot.net` (step 7 of the move).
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
| `boris/.env` (`BORIS_SIGNING_KEY`) | deploying boris |
| `meitar/shtootapp-firebase-adminsdk-fbsvc-e2602d4006.json` | push notifications, and deploying meitar |
| `~/.ssh/oci-key`, `~/.ssh/bastion-key`, the key named by `MICHAELSERV_KEY`, and the OCI API config (`~/.oci`) | server access |
| `~/.android/shtoot-upload.jks` and the `SHTOOT_UPLOAD_*` lines in `~/.gradle/gradle.properties` | Play release builds |
| `~/.android/debug.keystore` (optional) | Google sign-in in debug builds; otherwise register the new machine's debug SHA-1 |

Android builds need Node 22, the Android SDK and JDK 21 (`org.gradle.java.home` in `~/.gradle/gradle.properties`, with that
machine's path). Then, in `android/`: `npm install --legacy-peer-deps` and `npm run build:release`.
