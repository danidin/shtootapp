# Deploy targets: OCI and michaelserv7

Shtoot can be deployed to either target:

| Target | Machines | TLS | Access |
|--------|----------|-----|--------|
| **oci** (current) | partzoof VM (10.0.1.13) + ozen VM (10.0.1.66) | OCI LB, Let's Encrypt cert swapped by hand | bastion (`oci-ssh.sh`) |
| **michaelserv** | `michaelmedia@michaelserv7.duckdns.org:2222`, a single box running both partzoof and ozen | Caddy, auto-renewing | plain SSH |

Assumption: only one target serves `api.shtoot.net` at a time, because peh hardcodes that hostname. Each target has its own
Kafka, so two live targets would be two separate databases. Switching targets means copying the Kafka data (see
"Switching the active target").

## How it's built

`partzoof/docker-compose.yml` and `ozen/docker-compose.yml` are unchanged and still drive the OCI deploys.
`michaelserv/docker-compose.yml` `include:`s each of them, plus a small override file merged on top:

| File | Purpose |
|------|---------|
| `michaelserv/docker-compose.yml` | Includes partzoof and ozen together with their overrides, and adds Caddy (the only service that publishes a port: 443. Host port 80 is taken on the box) |
| `michaelserv/partzoof.override.yml` | `ports: !reset []` on ZooKeeper and Kafka, and advertises EXTERNAL as `localhost` |
| `michaelserv/ozen.override.yml` | `ports: !reset []`, `KAFKA_BROKER=kafka:29092`, `OZEN_HOST=api.shtoot.net` |
| `michaelserv/Caddyfile` | `api.shtoot.net { reverse_proxy ozen:4000 }`, with Let's Encrypt validated over 443 only (TLS-ALPN-01, `disable_http_challenge`). There is no HTTP→HTTPS redirect, which is fine because clients only use `https`/`wss` |

`!reset` is needed because Compose otherwise *appends* override `ports:` to the base file's list. Without it, Kafka
(9092), ZooKeeper (2181) and ozen (4000) would be exposed on the home box. The containers still reach each other over
the project network (`kafka:29092`, `ozen:4000`). `include` resolves each base file relative to its own folder, so
`build: .` and the Firebase SA mount in `ozen/` still work.

To check the merged result, run `cd michaelserv && docker compose config`. This needs Compose 2.24 or newer, for
`include` with a list of files and for `!reset`.

## `deploy.sh`

`./deploy.sh michaelserv` copies `ozen/`, `partzoof/` and `michaelserv/` to `~/shtoot/` on the box over plain SSH, then
runs `docker compose up -d --build` in `~/shtoot/michaelserv`. That restarts only the services whose config or image
changed. The SSH details are in `hosts.conf` (gitignored): `MICHAELSERV_SSH`, `MICHAELSERV_PORT` and `MICHAELSERV_KEY`.
The OCI targets (`ozen | partzoof | all`) are unchanged, and only they require the bastion settings.

For a shell on the box: `ssh -p 2222 -i ~/.ssh/michael michaelmedia@michaelserv7.duckdns.org`.

## Pre-checks on michaelserv7 (not verified yet)

The box only offers keyboard-interactive login (password or authenticator code), not keys.

1. **Login:** the box uses keyboard-interactive auth with an authenticator code. `deploy.sh michaelserv` opens a single SSH connection, so you get one prompt per deploy.
2. **Docker:** Compose must be **≥ 2.24**, which is needed for `include` with override files and `!reset`. `michaelmedia` must be in the `docker` group,
   and the docker service must be enabled at boot.
3. **RAM/disk:** Kafka and ZooKeeper need about 1–1.5 GB. If the box is short, set `KAFKA_HEAP_OPTS=-Xmx512m -Xms512m`.
4. **Port 443:** it must be free on the box (`ss -tlnp`). Port 80 is already taken, and Caddy doesn't need it. If an existing proxy holds 443, drop the `caddy` service
   and add a route from `api.shtoot.net` to `127.0.0.1:4000` in that proxy.
5. **Router and IP:** forward 443 to the box, make sure the connection isn't behind CGNAT, and make sure the
   DuckDNS updater is running.
6. **TLS dry-run:** temporarily serve `michaelserv7.duckdns.org { respond "ok" }` and run `curl` against it from outside.

## Switching the active target

The `shtootapp-events` topic is the whole database: retention is infinite and ozen replays it from the beginning on
startup. The same procedure works in both directions (OCI → michaelserv and back). Here *source* is the currently active
target and *dest* is the other one.

| | partzoof project | Volume names |
|---|---|---|
| OCI | `partzoof` | `partzoof_kafka-data`, `partzoof_zookeeper-data` (confirm with `docker volume ls`) |
| michaelserv | `michaelserv` | `michaelserv_kafka-data`, `michaelserv_zookeeper-data` |

1. **The day before:** lower the TTL on `api.shtoot.net` at GoDaddy to 600s.
2. **Create dest volumes:** deploy to dest, then run `docker compose stop` there so the volumes exist but nothing runs.
3. **Freeze source** (downtime starts): stop ozen, then stop Kafka and ZooKeeper.
4. **Dump each volume on source:**
   `docker run --rm -v <vol>:/v -v ~/:/b alpine tar czf /b/<vol>.tgz -C /v .`
5. **Copy** the tarballs to dest through the laptop. OCI goes through the bastion tunnel; michaelserv uses `scp -P 2222`.
6. **Restore each volume on dest:**
   `docker run --rm -v <vol>:/v -v ~/:/b alpine sh -c 'rm -rf /v/* && tar xzf /b/<vol>.tgz -C /v'`
   The Confluent images run as uid 1000, so check ownership with `ls -ln`. Copy ZooKeeper too, because Kafka's cluster ID
   in `meta.properties` has to match it.
7. **Start dest:** `docker compose up -d`. Then run
   `docker compose exec ozen wget -qO- localhost:4000/key/<known email>`, which should return a non-null key.
8. **DNS:**
   - To michaelserv: point `api.shtoot.net` at `CNAME michaelserv7.duckdns.org`. Caddy gets the cert once DNS resolves.
   - To OCI: point `api.shtoot.net` back to the LB's A record, and check that the LB cert hasn't expired.
9. **Smoke test:** web and Android log in, history loads, a 1:1 E2E message decrypts, and a push notification arrives.

Leave source's volumes untouched. They are the rollback. Anything posted on dest after the switch exists only on dest.

## Open questions

- **One active target, or both?** Should both targets serve users at once, for example michaelserv on its own hostname as
  a separate instance? That would need peh's API URL to be configurable instead of hardcoded `api.shtoot.net`. The plan
  above assumes one active target at a time.
- **Shared box?** Is michaelserv7 shared with other services? That decides the answer to pre-check 4.
- **Backups:** whichever target is active, nothing backs up the Kafka volume today. A nightly tar of it to the other
  target, or anywhere off-box, would also keep a recent copy ready for a switch.
