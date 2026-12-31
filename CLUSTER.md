# Partzoof as a cluster, and a second site

Status (2026-12-31): steps 1–8 done. Partzoof is the three-node cluster. michaelserv is the first site and the OCI
Micro the second, and the app moves between them. Next: the drills (step 9).

## Why

michaelserv runs everything, so a home outage stops Shtoot. Since SYNC.md the app shows history from the device during an
outage, but nobody can send or receive until michaelserv is back.

This plan makes two changes:

- **Partzoof becomes a three-broker Kafka cluster**, one broker at home and two on OCI. Every event is kept on all three
  brokers, so losing a site loses nothing.
- **The OCI Micro becomes a second site.** It runs ozen, kis, boris and meitar against the same cluster, and the app
  switches to it when michaelserv can't be reached.

It keeps to the principles in `MICHAELSERV.md`:
- There is still one Partzoof, with one log: one order and the same IDs on both sites.
- Copying events between brokers is Kafka's own job. No service merges anything.
- Both sites run the same services, unchanged except where noted below.

## The picture

```
                 app (web, Android): uses one site at a time, switches on failure
                 │                                         │
   ozen/boris/kis.shtoot.net                    ozen2/boris2/kis2.shtoot.net
                 │                                         │
                 │                              OCI load balancer, TCP 443 (passthrough)
                 │                                         │
┌─ michaelserv (home) ─────────────┐        ┌─ Micro (OCI, E2.1.Micro, 1 GB) ─┐
│ Caddy  ozen  boris  kis  meitar  │        │ Caddy  ozen  boris  kis  meitar  │
│ ayin (photos: this site only)    │        │                                  │
│ kafka 1                          │        │                                  │
└───────────────┬──────────────────┘        └───────────────┬──────────────────┘
                │  WireGuard mesh, 10.66.0.0/24 (OCI hosts dial home)
        ┌───────┴──────────────────┬────────────────────────┘
┌─ partzoof (OCI, A1, 1/6 GB) ┐  ┌─ partzoof2 (OCI, A1, 1/6 GB, new) ┐
│ kafka 2                     │  │ kafka 3                            │
└─────────────────────────────┘  └────────────────────────────────────┘
```

| Host | WireGuard IP | Runs |
|------|--------------|------|
| michaelserv | 10.66.0.1 | Kafka node 1, all services, Caddy |
| partzoof (existing A1, 1 OCPU, 6 GB) | 10.66.0.2 | Kafka node 2 |
| partzoof2 (new A1, 1 OCPU, 6 GB) | 10.66.0.3 | Kafka node 3 |
| Micro (existing E2.1.Micro, 1 GB) | 10.66.0.4 | ozen, kis, boris, meitar, Caddy |

**Cost:** nothing on Pay As You Go.
- A1 uses 2 of the 4 free OCPUs and 12 of the 24 GB.
- Storage: three boot disks of about 47–50 GB each, out of the free 200 GB.
- Traffic: far under the free 10 TB a month.

## The cluster

- **KRaft, not ZooKeeper.** Each node is both a broker and a controller (combined mode), so there are three containers,
  not six. KRaft is where Kafka is going (ZooKeeper is gone in Kafka 4). It also frees ZooKeeper's memory on michaelserv,
  which only has about 1–1.5 GB for Kafka.
- **The OCI hosts keep their current layout:** no public IPs and no ingress, reached through the bastion. The only way
  in from the internet is the load balancer.
- **`shtootapp-events` keeps its single partition,** so the whole history keeps one order.
  - Replication factor 3, `min.insync.replicas` 2: a write counts once 2 of the 3 brokers have it.
  - Producers send with `acks=all`.
  - Unclean leader election stays off, so a broker that fell behind can never become leader and drop acked events.
- **Node 1 (michaelserv) is the preferred leader.** A client talks to the partition's leader wherever it is, so with the
  leader in OCI, michaelserv's services would write and read through the tunnel. Kafka moves leadership back to node 1
  a few minutes after it returns (on by default). Writes still wait for one OCI node either way: that copy is the point.
- **Reading from the nearest copy** (follower fetching, by labeling each node and service `home` or `oci`) would let
  the Micro's services read from OCI instead of from michaelserv. Not done: first measure the round trip once the
  tunnel is up.
- **`__consumer_offsets` also gets 3 replicas.** meitar's sending group (below) is the first thing to rely on committed
  offsets.
- **Each node listens only on its WireGuard IP**, and advertises that IP. Services list all three brokers in
  `KAFKA_BROKER` (comma-separated) instead of `kafka:29092`, and stay connected while any one broker is down.
- **The heap is capped** at about 512 MB on michaelserv. The A1 nodes can have more.

**What survives what:**

| Down | Result |
|------|--------|
| michaelserv (home internet, power) | Nothing is lost. The OCI brokers are 2 of 3 and keep accepting writes. The app moves to the Micro. |
| One OCI broker | Nothing noticeable. 2 of 3 are still up. |
| The Micro | The second site is gone; michaelserv carries on as now. |
| All of OCI | Writes stop everywhere, even with michaelserv fine: 1 of 3 isn't a majority. History still shows (from the device and ozen's memory). |
| Only the tunnel from home | Same as "all of OCI" for michaelserv's services. ozen there has to say so (step 7), so the app moves to the Micro. |

The last two rows are the price of having the majority in OCI. Moving it home would need a second home broker, which a
home outage takes down along with the first.

## WireGuard

- **A full mesh of the four hosts** on 10.66.0.0/24. Kafka's ports are never public, and every node is known by one
  address (its WireGuard IP) to everyone.
- **Each host has one key pair.** Private keys stay on their host (in `/etc/wireguard`) and never go in the repo; the
  repo keeps only a template with the public keys and IPs.
- **The OCI hosts dial home.** They have no ingress, but they do reach the internet (they pull images). Each one
  connects out to `michaelserv7.duckdns.org:51820` and keeps the connection open (`PersistentKeepalive = 25`). So:
  - The home router forwards UDP 51820 to michaelserv, next to the 443 it already forwards. WireGuard doesn't answer
    packets without a valid key, so scanners see nothing there.
  - The home IP can change behind the DuckDNS name, and WireGuard looks a name up only when it starts. The OCI hosts
    run wireguard-tools' `reresolve-dns.sh` on a timer to follow it.
- **Between OCI hosts,** the tunnels use the VCN's private IPs as endpoints. That traffic never leaves the VCN; the
  subnet's security list must allow UDP 51820 inside it.
- **Nothing in OCI changes for WireGuard:** no public IPs, no new listeners.

## The second site (the Micro)

- **The services:** ozen, kis, boris and meitar, unchanged and built from the same compose files, behind their own Caddy.
  1 GB is enough for these Node services. The Micro runs no Kafka.
- **The way in is the existing OCI load balancer,** with its 443 listener changed to plain TCP passthrough to the Micro's
  port 443. Caddy on the Micro does TLS and gets its own certificates over TLS-ALPN-01, as on michaelserv; the load
  balancer only forwards bytes. The load balancer's hand-renewed certificate (it expires 2027-01-05) stops being needed.
- **The hostnames:** `ozen2.shtoot.net`, `boris2.shtoot.net`, `kis2.shtoot.net` and `meitar2.shtoot.net` point at the
  load balancer's IP, like `api` does now.
- **`api.shtoot.net` is dropped** when the listener becomes TCP. Only apps from before v7 used it, and they're
  unsupported. Its DNS record can go too.
- **boris** has its own signing key, made on the Micro and kept there. Services accept every key boris announces on
  Partzoof, so either site's sessions work at both, and michaelserv's key never leaves michaelserv.
- **ozen and kis** build their state from the log as now, and see the same order and IDs. An app that switches sites
  keeps its saved list: its `after` ID exists on both.
- **ayin stays on michaelserv only.** Its photos are files on that disk, not in Partzoof. During an outage, text works,
  but photos don't load or upload. Making photos survive needs storage both sites can reach (see Later).

### meitar on two sites

Today every meitar boot reads the whole log with a throwaway group, and pushes every shtoot that arrives after it
started. Two meitars would send every push twice.

The change:
- **Tokens:** every meitar keeps reading the whole log with a throwaway group, as now. Only the tokens come from this
  reader.
- **Pushes:** a second consumer in one fixed group, `meitar-push`, sends the pushes. With one partition, Kafka gives it
  to one meitar at a time. If that meitar stops (`docker stop`), the other takes over in about a second; if it crashes
  or loses its connection, in about 30 seconds.
- **Sending:** that meitar sends from the group's committed offset, committed after each push, and pushes a shtoot
  only once its token reader has read past it (so a token registered just before is used). Nothing said during a
  handover is skipped, and nothing is pushed twice unless meitar dies mid-push.
- **Old news isn't pushed:** shtoots more than an hour old are skipped, so a meitar back from a long gap doesn't
  flood phones.
- **A side benefit:** shtoots said while meitar is restarting now get their push too.

## The app

- **`peh/config.js` names both sites,** each with its ozen, boris and kis URLs. The app uses one site for all three at a
  time, starting with michaelserv. Photos always use `ayin.shtoot.net`.
- **The app switches sites when** the connection to its current site fails a few times in a row, or that site's ozen
  reports it can't reach Partzoof (step 7). It stays on the site it switched to.
- **Going back to michaelserv:** the app checks michaelserv every 15 s and returns once it has answered for a minute,
  so most traffic returns home after an outage.
- **Notifications** need nothing new. Both meitars know every token, because the tokens come from the shared log.

## Steps

1. **The new A1 VM** (done 2026-12-30, 10.0.1.216). Create partzoof2 (1 OCPU, 6 GB, Ubuntu, about 50 GB boot disk) in the same private subnet as the
   others, with no public IP, and install Docker.
2. **WireGuard.**
   - Forward UDP 51820 to michaelserv on the home router.
   - Allow UDP 51820 inside the OCI subnet.
   - Install and configure the mesh on all four hosts, with the DNS re-resolve timer on the OCI ones.
   - Check that every pair can ping, and that the tunnels come back after michaelserv restarts.

   Done for the OCI hosts (2026-12-31):
   - Each host's key is in `/etc/wireguard/private.key` and its config in `/etc/wireguard/wg0.conf`; the firewall rules
     are saved.
   - Hosts and containers on each host reach every other host through the tunnel.
   - partzoof2 came back with its tunnel after a reboot.
   - The UDP 51820 rule is in `shtoot-private-security-list`, and the home router forwards UDP 51820 to michaelserv.
   - Oracle's minimized image has no `ping` and no `reresolve-dns.sh` example, so the re-resolve timer will be a small
     script of our own.

   michaelserv joined the same day:
   - michaelserv runs Fedora 43. `wireguard-tools` came from dnf. firewalld opens UDP 51820 and puts `wg0` in its
     `trusted` zone. Docker starts after the tunnel at boot.
   - michaelserv's peers have no Endpoint: the OCI hosts dial `michaelserv7.duckdns.org:51820` and keep the tunnel
     open (`PersistentKeepalive = 25`). `wg-reresolve.timer` on each OCI host looks the name up again every minute, so
     a new home IP heals within a minute or two.
   - All three OCI hosts handshake with michaelserv and reach its port 443 through the tunnel. A TCP connect from the
     Kafka hosts takes about 10 ms.
   - michaelserv reaches both Kafka nodes' port 9092, from the host and from a container, and the Micro's SSH.
   - Not yet checked: the tunnels coming back after michaelserv restarts. Check at the next reboot.
3. **The cluster, empty.** `partzoof/cluster.yml` is one KRaft node (`cp-kafka:8.1.0`, Kafka 4.1), with the node ID and
   WireGuard IP from each host's `.env`; it replaced `partzoof/docker-compose.yml` at step 5. Services take a
   comma-separated `KAFKA_BROKER`. Then start it on the three hosts with no data, and create `shtootapp-events` with 3
   replicas and `min.insync.replicas` 2.
   Nodes 2 and 3 run on partzoof and partzoof2 (2026-12-31), with Docker set to start after the tunnel at boot. They
   form the controller majority, with node 2 leading, and use about 320 MB each. The topic is created once node 1
   joins.
   Tested locally (2026-12-30), as three nodes on one Docker network:
   - 3,000 events copied from a ZooKeeper broker (`partzoof/copy`) matched record by record.
   - With the leader stopped, a write took 71 ms and kis saw it. kis restarted fine with that node still down.
   - With two nodes stopped, writes failed ("Not enough in-sync replicas"), as they should.
   - Once the nodes were back, all three had the same 3,002 events.
   - Each node used about 330 MB.
4. **meitar's push group** (the change above). Deploy it to michaelserv; it still works with one broker.
   Tested locally (2026-12-31) with two meitars on the three-node cluster, Firebase replaced by a log of sends:
   - Each shtoot was pushed once, by one meitar. History and a two-hour-old shtoot weren't pushed.
   - A token registered right before a shtoot was used for it.
   - Handover took 1.2 s after `docker stop` and 27 s after `kill -9`, with nothing lost.
   - With both meitars down, the shtoots said meanwhile were pushed when one came back.
   - Nothing went out twice. A first version did repeat pushes after a crash (offsets were saved every 5 s), so
     offsets are now committed after each push.
5. **The move.** A short planned stop, like 2026-12-16:
   - Stop michaelserv's services.
   - Copy every event from the old Kafka to the cluster with `partzoof/copy/copy-events.mjs`, which keeps each
     record's key, value and timestamp, then reads the cluster back and checks every record. ozen uses the record
     timestamp, and nothing uses offsets, so copying is safe.
   - Compare the counts per event type.
   - Point michaelserv's services at the cluster and start them.
   - Keep the old Kafka and ZooKeeper on michaelserv as the rollback.

   Prepared 2026-12-31:
   - michaelserv's services take `PARTZOOF_BROKERS` from `michaelserv/.env`. The old Kafka, ZooKeeper and their override
     files are gone from the compose files.
   - `./deploy.sh partzoof-node 1` starts node 1 in `~/partzoof-node`, like nodes 2 and 3. Then it creates the topic,
     empty, and checks that a container on michaelserv's compose network reaches node 1. Shtoot keeps running on the
     old Kafka meanwhile.
   - `./deploy.sh move` makes the move. It refuses unless the old Kafka is running and the cluster's topic is empty.
     It builds first, while Shtoot runs, then:
     - stops the five services;
     - copies and checks every event (`partzoof/copy`, in a `node:20-alpine` container on the compose network);
     - starts the services on the cluster;
     - stops the old Kafka and ZooKeeper but keeps their containers.

     If the copy fails, it starts the old services again, as they were.
   - The old ZooKeeper's state is in its container's anonymous volumes, not in `zookeeper-data`. Removing the container
     loses that state, and the old Kafka then refuses its data ("doesn't match stored clusterId"). Found in the
     rehearsal. So the move stops the old containers but doesn't remove them.
   - Until the move, `./deploy.sh michaelserv` refuses to run while the old Kafka is running: it would start the
     services on the empty cluster.
   - Rollback: stop the services, start `michaelserv-zookeeper-1` and `michaelserv-kafka-1`, and deploy the commit from
     before the move. Events written to the cluster after the move would be lost.
   - After the move: remove `deploy_move` and `NOT_BEFORE_MOVE` from `deploy.sh`. Once the cluster has proven itself,
     remove the old containers and volumes.

   Rehearsed locally the same day, in a separate Docker daemon. The stand-in for michaelserv ran last commit's code on
   an old Kafka with 1,501 events, next to an empty three-node cluster:
   - **A failing copy:** nodes 2 and 3 were paused once the services had stopped. The copy failed, and the old services
     came back on the old Kafka with all 1,050 of a user's shtoots. The cluster stayed empty.
   - **The move:** 1,502 events were copied, each checked, with the counts per type matching. The services came back on
     the cluster, and ozen showed the same 1,050 shtoots and answered `/health`. The old Kafka and ZooKeeper were
     stopped, with their containers and volumes kept. meitar's push group had one member and started at the end. The
     whole run took 44 s, including a cached build.
   - Run again, the move refused ("nothing to move"), and the regular deploy's guard let it through.

   Moved 2026-12-31:
   - Node 1 joined, and the topic was created with node 1 leading and all three replicas in sync. From OCI, node 1 is
     about 10 ms away.
   - The copy moved 2,408 events and checked each one. The old log's offsets had reached past 2,422, but offsets have
     gaps and aren't a count. With boris's announcement at start, the cluster then held 2,409.
   - All five services answer through Caddy. The old Kafka and ZooKeeper are stopped and kept.
   - `deploy_move` and its guard are removed from `deploy.sh`.

   The old ZooKeeper Kafka on the existing OCI VM holds only the pre-move copy. Back it up, then remove it before that VM
   becomes node 2.
   Removed 2026-12-31 without a backup, since every event in it is also in the cluster: its three containers and their
   volumes, the old images and `~/partzoof`. Node 2 was untouched and stayed in sync.
6. **The second site.**
   - Add an `oci/` compose (ozen, kis, boris, meitar, Caddy) and its `.env`.
   - Add a deploy target in `deploy.sh`, through the bastion like the old OCI deploys.
   - Change the load balancer's 443 listener to TCP, with the Micro's port 443 as its only backend. Allow 443 from the
     load balancer's subnet to the Micro.
   - Add the three DNS records, pointing at the load balancer, and remove `api`'s.
   - Deploy, then check each service's health and a sign-in on the second site.

   Prepared 2026-12-31:
   - `oci/` has the compose file, Caddyfile and `.env`, with a fourth hostname for meitar: `ozen2`, `boris2`, `kis2`
     and `meitar2`.
   - `./deploy.sh oci` does the following:
     - copies `oci/` and the four services to the Micro;
     - adds a 2 GB swap file, since the Micro has 1 GB and no swap;
     - makes boris's signing key on the Micro, once;
     - removes the stopped single-service deploys from before the move;
     - builds one service at a time, then starts them.
   - The Micro's boris has its own signing key, and michaelserv's stays on michaelserv. Services accept every key boris
     announces, so sessions from either site work on both. Tested locally with two boris instances on different keys:
     each one's sessions worked on both ozens.
   - The sign-in pages try the other site's boris when theirs doesn't answer or fails (`signIn` in `config.js`).
     Without this, a device whose saved site is down couldn't sign in, since only the main page switches sites.

   Going live, after step 5:
   1. `./deploy.sh oci`. Caddy keeps retrying its certificates until steps 2–4 are done. Then remove from
      `deploy_oci` the loop that removes the old `ozen` and `meitar` deploys: it's needed only on this first run.
   2. Load balancer `ozen-gateway-lb` (129.159.149.175):
      - In backend set `ozen-backend-set`, change the health check to TCP on port 443, and the backend from
        `10.0.1.66:4000` to `10.0.1.66:443`.
      - Change listener `ozen-gateway-listener` from HTTP with SSL to TCP on 443, without SSL.
   3. Security list `shtoot-private-security-list`: add TCP 443 from `10.0.0.0/24`, the load balancer's subnet. Then
      remove the three TCP 4000 rules from that subnet: one is labeled, two are copies.
   4. DNS: A records `ozen2`, `boris2`, `kis2` and `meitar2` → 129.159.149.175. Remove `api`.
   5. Check each `/health` on the second site, and a sign-in there.
   6. Delete the load balancer's certificates (`api.shtoot.net`, `api2`, `api-shtoot-net-2026-10`,
      `cert_ls_2025-1007-1410`).

   Going live, 2026-12-31:
   - Step 1: deployed in about 7 minutes. The old deploys were removed, and the loop that removed them is gone from
     `deploy_oci`. All four services answer `/health` (so ozen reaches Partzoof), and boris announced its own key. The
     Micro uses 390 MB of its 952 MB, plus 193 MB of swap.
   - Steps 2 and 3: done through the OCI API. The load balancer passes TCP 443 to `10.0.1.66:443`, and its TCP health
     check passes. A TLS connection through it reaches Caddy on the Micro. The security list allows 443 from
     `10.0.0.0/24`, and the 4000 rules are gone.
   - Step 4: the four records point at the load balancer, and `api` is gone. Caddy on the Micro got Let's Encrypt
     certificates for all four names within minutes.
   - Step 5: all four `/health` answers are 200 over HTTPS. kis2 serves the same keys as kis, and ozen2 refuses requests
     without a session. A sign-in on the web with the site set to 2 went to boris2 and worked. The app then moved back
     to michaelserv by itself, and the session from boris2 kept working there.
   - Step 6: the four certificates were deleted the same day. The load balancer holds none now.
7. **ozen says when it can't reach Partzoof.** A `/health` answer that fails when the producer can't reach the cluster
   (for example when only the tunnel is down), so the app's switch has something to go on.
   Built 2026-12-31: ozen asks the partition's leader for the log's end every 10 s, and `/health` answers 503 once that
   has failed for 30 s.
8. **The app.** Both sites in `config.js`, and the switching logic. Release the web and Android after the second site
   is live. Older apps keep using michaelserv only.
   Built 2026-12-31:
   - `config.js` lists both sites and takes every address from the one in localStorage `site`.
   - shtoot-peh checks its site's `/health` every 15 s and whenever the connection drops. After two failures in a row
     it moves, by reloading, to a site that answers. It goes back to michaelserv once michaelserv has answered for a
     minute and nothing is being typed. A draft survives the switch.

   Tested locally with two sites on one Kafka:
   - Stopping site 1's ozen moved the app to site 2 in about a second, with its draft and messages. Sending worked
     there, and the other user saw it.
   - It came back home 65 s after ozen did.
   - With Kafka paused, both sites answered 503 and the app stayed where it was.

   Released before the second site exists, the app behaves as now: `ozen2.shtoot.net` doesn't answer, so it never
   moves.
9. **Drills:**
   - Block michaelserv's internet: the app moves to the Micro, messages and pushes work, and nothing is lost when it
     comes back.
   - Stop one OCI broker: no visible effect.
   - Stop both OCI brokers: sends fail with an error, history still shows.
   - Cut only the tunnel: the app moves to the Micro.

## Decisions

- **Three brokers, two of them on OCI.** One home broker is the most home can add: a second one fails along with the
  first.
- **KRaft, set up fresh and filled by copying,** rather than migrating ZooKeeper in place. Nothing depends on offsets,
  and a copy can be checked by counting, like the move on 2026-12-16.
- **One site at a time per app, not per service.** A session, its key lookups and its subscription stay together, and
  "which site am I on" has one answer.
- **Hostnames `ozen2`, `boris2`, `kis2`.** Any names work; the app only needs to know both sets.
- **No ingress on OCI hosts.** The load balancer is the only way in, and the tunnels are dialed from OCI to home.
- **The load balancer passes TCP through** rather than terminating TLS, so certificates renew themselves in Caddy.

## Later

- **A third site,** the only way no single site's outage stops writes. With two sites one always holds the majority;
  here it's OCI, so an OCI outage, account trouble or a broken tunnel stops sends everywhere (history still shows),
  where today OCI doesn't matter. The third node would be somewhere sharing nothing with home or OCI, for example a
  Raspberry Pi (4 GB, with an SSD) at another home, dialing into the tunnel like the OCI hosts. Then OCI keeps one node
  (partzoof) and partzoof2 goes.
- **Monitoring** the tunnel and the cluster, with an alert when a node drops out of the in-sync replicas: a broken
  tunnel is the likeliest of those outages, and the one in our hands.
- **The site list from `shtoot.net/peh/sites.json`,** when the list is about to change (a third site, say). The app
  would fetch it from GitHub Pages, keep the last copy, and fall back to the list in `config.js`, so adding or
  reordering a site needs no Android release. This is the useful part of a control plane: a gateway in the request path
  would be one more thing that must survive either site's outage, and only the app sees its own path to each site.
- **Photos on both sites:** ayin's files in storage both sites reach (for example OCI Object Storage, whose free tier
  is 20 GB), or copied between the two ayins.
- **One address per service,** with DNS failover in place of the app switching. GoDaddy has no health-checked DNS, so
  this would mean moving DNS (for example to Cloudflare).
- **Backups:** Kafka's three copies protect against a lost site, not against a bad event or a mistaken delete. Partzoof
  still needs a backup of its own.
