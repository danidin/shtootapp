# The missile game

A game for the two members of a 1:1 space. One launches a missile with a swipe; the other hears dramatic music, sees it fly
and has to reach the shelter before it lands, or the turret and shoot it down. Roles swap every round; first to 3 points wins.

## How a game goes

1. Either member taps 🚀 (in the compose box, left of the camera) in a 1:1 space. A system shtoot appears in the space,
   "Danny started a game 🚀", with Join for the other member (pushed to them like any shtoot) and Cancel for the one
   who started it, while it waits.
2. When both have joined, both see the same screen: a street from the side, a shelter, a turret, the defender on the
   street, and the launcher off the left edge.
3. **The attacker** swipes up and to the right from the launcher: the swipe's direction is the launch angle, its length
   the power. A high lob flies longer and gives the defender more time; a flatter shot is quicker, but too flat and it
   blows up on the wall in front of the launcher, which is the defender's point. While aiming, the arc shown turns
   red when it would hit the wall. The attacker sees the defender run, live.
4. **The defender** hears the music start the moment the missile is launched and sees it fly. They tap a spot on the
   street to run there. At impact they're safe inside the shelter, a tie; anywhere else, wherever it lands, they're
   hit. Standing at the turret, they tap the sky (above the figure) to shoot there: a shot that reaches the missile
   brings it down, and that's their point. A miss leaves them in the open. Who runs is a character picked at random
   every round (🐔, 🤡, 🦖, 👵…), the same on both phones; it shouts while the missile is in the air, flies off
   spinning when hit and peeks out of the shelter when safe.
5. A hit scores for the attacker; a shot-down missile, or one on the wall, for the defender; sheltering scores for no
   one. After 4 s showing the result, the next round starts with the roles swapped. First to 3 wins. Either member can
   leave at any time, which ends the game.

## The world

All in street units: the street runs from x = 0 to 100, the launcher stands at x = −20.

| | Value (`WORLD` in `peh/game-rules.js`) |
|---|---|
| Shelters | 1, 6 wide; a new place every round |
| Turret | 1, 4 wide (the defender shoots from within 2 of its centre), at least 10 from the shelter; a new place every round |
| Shots | from 3 up at the turret, in a straight line at 40 per second for 120; one that comes within 4 of the missile brings it down (checked every 10 ms). At most one every 0.5 s (`RELOAD_MS`) |
| Defender's start | 7 to 11 from the shelter (the nearest spot to that, in the rare layout with none); the turret can be anywhere |
| Defender's speed | 5 per second |
| Blast radius | 8, as drawn only: out of a shelter is a hit anywhere |
| Flight | a plain ballistic arc under gravity 4. The swipe's length (power, 0–1) is where it lands, from x = 0 to 100; its angle, clamped to 25°–75°, how high it flies there. From 2.2 s (flat, short) to 15 s (a high lob to the far end) |
| Wall | at x = −10, 8 high: a missile lower than that as it passes blows up on it. It stops everything under about 42°, and under 58° for the shortest shots |
| Siren | 1.5 s between the launch and lift-off: covers the time the launch takes to reach the defender (the name is from before the music) |

The layout comes from a hash of the game's ID and the round, so it's the same on both phones without being sent.
Even the quickest shot that clears the wall (5.5 s from the launch, at about 58° to the near end) leaves the defender
nearly 3 s to react, beyond the 2.2 s to run 11 and 0.4 s for the network. So the attacker's real choice is time: a
quick, flat shot just over the wall gives the least; where it lands only shows.

## Events

Each move is an event in Partzoof, keyed `game-*`, in a topic of its own: `shtootapp-games`, kept for a day (a game
ends after 10 minutes without a move), one partition on all three nodes like `shtootapp-events`
(`create-games-topic` in `partzoof/cluster.yml`). irun stamps each with its time, `at` (ms, the server's clock;
both sites' clocks are NTP-synced).

A game's start and its result are also **system shtoots** in the space (see "System shtoots" below): `shtoot-said`
events in `shtootapp-events`, made by irun.

| Key | Value | Sent when |
|---|---|---|
| `game-joined` | `{ game, space, email, at }` | A member taps 🚀 (a new `game` ID) or Join (the existing one) |
| `game-launched` | `{ game, round, email, angle, power, at }` | The round's attacker swipes (angle in degrees, 0–90; power 0–1) |
| `game-ran` | `{ game, round, email, x, at }` | The defender taps a spot: run there from wherever they are |
| `game-fired` | `{ game, round, email, angle, at }` | The defender, at the turret, taps the sky (angle in degrees, 0–180: 0 is right, 90 up) |
| `game-left` | `{ game, email, at }` | Either member leaves |

**The outcome is worked out from the events, not announced.** The launch fixes the impact's time and place; the
defender's `game-ran` events before the impact fix where they were, and their `game-fired` events whether, and when,
a shot brought the missile down first. The launch also fixes whether, and when, it hits the wall. The round ends at
the first of these: the impact, the wall or the shot. Every app, and anything reading the topic later, gets the same
result, so there's no referee, and no question of which site's irun decides. The rules live in one
module, `peh/game-rules.js`, used by the app:

- The game starts once both members of the space have joined it. Round 1's attacker is the member who joined first.
- Round *n* starts 4 s after round *n − 1*'s end (at the second join for round 1). Its attacker is whoever defended
  round *n − 1*.
- The first `game-launched` of a round from its attacker counts; any other launch is ignored. So is a `game-ran` not
  from the defender, before the launch (the defender can't wait in a shelter) or at or after the round's end; and a
  `game-fired` the same, or not standing at the turret, or less than 0.5 s after the last shot that counted.
- A `game-left`, or a game with no event for 10 minutes, ends it.

An event that breaks these rules is ignored by everyone alike.

## irun

A small service, like kis: **irun** (Hebrew: event), at `irun.shtoot.net` and `irun2.shtoot.net`, port 4500, on both
sites.

- **One WebSocket per app,** `wss://irun[2].shtoot.net/ws`, with the session token as the first message.
- **In:** `join`, `launch`, `run`, `fire`, `leave` and `result` messages. irun checks the session (boris's keys, as everywhere) and that the
  sender is one of the two members of the space the game is in (a 1:1 space: exactly two different members), checks
  the fields' types, stamps `at` and produces the event. It doesn't apply the game's rules. A `join` that starts a game
  also makes its start shtoot; a `result` (`won`, `lost`: whole numbers, `won` the larger) makes the result shtoot,
  once per game.
- **Out:** every `game-*` event of the games in the user's 1:1 spaces, as irun consumes them. On connecting, the
  events of the user's games that haven't ended, so an app that reconnects (or switches site) mid-game catches up;
  and the server's time, so the app can place `at` on its own clock.
- **State:** the events of games that haven't ended, in memory, read from `shtootapp-games` at boot, and boris's
  signing keys from `shtootapp-events`; and, per game, whether its result was said (lost on a restart). Nothing else.

## System shtoots

A game's start and result, as shtoots in its space, kept in the history like any:

| Text | From | Made when |
|---|---|---|
| `started a game 🚀` | the member who started it | irun takes the `join` that starts the game |
| `won 3–1 🏆` | the winner | the winner's app sees the game over and sends `result`, once; irun says it once per game |

- **A `shtoot-said` event** in `shtootapp-events`, as ozen's own, with one more field, `game`: the game's ID. ozen
  keeps it and serves it (`game` on `Shtoot`); `createShtoot` has no `game`, so people can't make one.
- **Not encrypted or signed:** irun makes them. So the app shows a shtoot as a system line (centred, "You" or the
  sender's name, then the text) only with a `game` and exactly one of these texts; anything else with a `game` is an
  ordinary unsigned, unencrypted shtoot, with its ⚠️. A server can't put words of its own in a system line.
- **Join and Cancel** on the start line come from the game's state in irun while it waits for the second member.
- **Pushed by meitar** like any shtoot, to the other member: "Danny: started a game 🚀", "Danny: won 3–1 🏆". The web
  shows the same notification while the page is open.
- **The result is the winner's app's word:** irun doesn't apply the rules (see "What this isn't"). If both sites' iruns
  heard it, or irun restarted between two, it could be said twice.

## The app

- **🚀** in the compose box of a 1:1 space, left of the camera. Tapping it starts a game, or joins the one the other
  member started (not a second one while ours waits).
- **Join and Cancel** on the game's start line in the messages (see "System shtoots").
- **The game screen:** a full-screen canvas over the space, in portrait. The score and whose turn it is at the top,
  Leave in the corner. Drawn simply: ground, the shelter and the turret, a figure, the missile and its trail, the
  shots, a flash on impact (in the air for a shot-down missile).
- **Sound:** dramatic music made with Web Audio (no sound files), from the launch to the end of the round: D minor at
  140 bpm, a driving bass under brass chords and timpani, the drums doubling and strings joining in the last 4 s. The
  phone vibrates on impact.
- **After a game,** its result line in the messages: "You won 3–1 🏆" (see "System shtoots"). Each player keeps the
  final screen until they tap Close.

## What this isn't

- **Fair against a cheater:** the rules run in the apps, and irun doesn't check them. Between two friends that's fine;
  a modified app could only ignore events it doesn't like on its own screen.
- **Real-time to the frame:** a move takes about 0.1–0.3 s to reach the other phone (to Partzoof and back). The
  defender's runs are targets with times, so the attacker's screen shows them smoothly, a moment late.

## Steps

1. **irun:** the service, its WebSocket and its checks, a compose file like kis's. Tested locally against a throwaway
   Kafka: two users joining, a launch, runs, the stream to both, catching up on reconnect, a stranger and a 3-member
   space refused.
   **Done:** `irun/` (`index.ts`, `auth.ts` copied from kis, Dockerfile, compose). Also: game IDs are 16 hex digits
   made by irun; at most 20 moves a second per connection; a ping every 30 s keeps the connection through the proxies.
   Tested against a throwaway Kafka with test users: a bad token refused and closed; a new game reaching both members
   and not a stranger; the stranger's join, new game and launch refused; a 3-member space and a space of one refused;
   join, launch and run reaching both with their fields and times; bad fields refused; a reconnect catching up; a burst
   cut to 20 a second; a leave reaching both and ending the game; after a restart, only the game still going rebuilt
   from Partzoof. The image runs in 26 MB.
2. **Hosts:** DNS `irun` (→ michaelserv) and `irun2` (→ the load balancer, 129.159.149.175) — you add these; Caddy
   blocks on both sites, irun in `michaelserv/docker-compose.yml` and `oci/docker-compose.yml`, `deploy.sh`'s
   directories. The Micro has about 500 MB free: irun should stay well under 100 MB.
   **Prepared:** irun in both sites' compose files, Caddyfiles (port 4500; Caddy passes the WebSocket through) and
   `.env` files (`IRUN_HOST`), in `deploy.sh` (michaelserv's directories; the Micro's copy and its one-at-a-time
   builds) and in the root compose for local runs. Checked: both compose files and Caddyfiles parse, and route
   `IRUN_HOST` to `irun:4500`. Deploy once both names resolve: Caddy asks Let's Encrypt for their certificates at start,
   and failed attempts count against its limits.
   **Done** on 2027-01-02: DNS added, both sites deployed. `irun` and `irun2` answer 200 with Let's Encrypt
   certificates, and each WebSocket refuses a bad token (the generic "Not allowed", closed with 4403).
3. **`peh/game-rules.js`:** the world from the seed, the flight, the defender's position, the rounds and the score, as
   plain functions of the events. Unit-tested in Node; the constants tuned here.
   **Done:** `layout`, `flight`, `missileAt`, `defenderAt` and `gameState(events, now)`, which gives the phase
   (`waiting`, `aiming`, `flying`, `result`, `over`, `ended`), the round, its attacker and defender, the layout, the
   launch and runs, each round's result and the score. `tests/game-rules.test.mjs` (`node --test tests/`), 12 tests:
   layouts over 2000 games, flight times and arcs, the quickest shot still escapable, running, waiting, a hit, a
   shelter reached in time and too late, out of the blast, every ignored move, first to 3 with the roles swapping,
   a leave and the idle end.
4. **peh, the game:** 🚀, the bar, the game screen (swipe, tap, drawing, siren), the WebSocket to the site's irun
   (`IRUN_URL` in `config.js`). Tested with two browsers, one with touch.
   **Done:** `peh/shtoot-game.js` (`<shtoot-game>`, above the messages in `index.html`). The attacker sees the first
   40% of the arc while swiping; a swipe counts from 20 px, and from there its length is where it lands (the whole
   street over 60% of the screen's shorter side). The defender's own runs are drawn at once, before irun sends them
   back. Figures and shelters are drawn 1.6 times their size, to be seen on a phone (the rules use the real sizes);
   inside a shelter the defender isn't drawn and the shelter is outlined. Each player keeps the final screen until
   they tap Close, which leaves the game and puts "You won 3–1" in the bar. Tested with two browsers, a phone with
   touch and a computer with the mouse, against irun, ozen and kis run locally: Play, Waiting and Join; a lob and
   the defender reaching a shelter (their point); quick rounds to 3–1 with the roles swapping; Close on each side;
   a new game while the other still had the old result open; Leave closing both screens.
5. **meitar and Android:** the invite push; `ShtootMessagingService` shows `type: 'game'` and opens the space.
   **Done:** meitar's token reader notes the offset of each game's first `game-joined`; the pusher sends the invite
   only for that one. Android adds "wants to play 🚀" to the space's notification, which opens the space. Tested
   with a local Kafka and meitar with a stand-in for FCM that records each send: a start pushed once, to the other
   member only; the second join, a launch and a start two minutes old pushed nothing; after a restart, nothing again,
   and a repeated join of the old game nothing; shtoots still pushed. The web notification, tested in two browsers:
   shown when the other space is on screen, not when this one is.
   **Moved to `shtootapp-games`** (2027-01-02). Tested again with a local Kafka that doesn't create topics: irun's
   checks, including the restart, with the moves in `shtootapp-games` and none in `shtootapp-events`; the
   two-browser game and invite; meitar's invites as above, a `game-joined` in `shtootapp-events` ignored.
6. **Release:** create `shtootapp-games` (`create-games-topic`, from any node: the cluster doesn't create topics on
   its own), then deploy both sites (irun, meitar), push peh, build Android.
   **Done** (2027-01-02): the topic created (3 replicas, node 1 leading), both sites deployed and healthy, peh pushed,
   Android v52 built. The Android sync copies a list of peh files: `shtoot-game.js` and `game-rules.js` were added
   to it in `android/scripts/sync-peh.js`. Still to try on phones: the siren, the vibration, the invite push, the
   swipe and the taps.

## Decisions

- **A service of its own,** not game moves as shtoots: they'd fill the message list, the history store and meitar's
  pushes, and ozen is shtoots only.
- **A topic of its own:** moves are many and matter for minutes; `shtootapp-events` keeps everything forever, and
  every service reads all of it at boot.
- **No referee:** the result follows from the events by the same rules everywhere.
- **The defender hears the music and sees the arc,** so they can judge where it will land.
- **First to 3,** roles swapping every round.
- **An invite push** through meitar: since 2027-01-02, the start shtoot's push.
- **One shelter and a turret** (2027-01-02), instead of two shelters: the defender's choice is to hide or to fight.
  Both phones need the new app: an old one knows no `game-fired` and sees two shelters.
- **A wall before the launcher** (2027-01-02): flat shots, which gave the least time, blow up on it, the defender's
  point. Both phones need the new app for this too.
- **Music instead of the siren** (2027-01-02), made in the page like the siren was.
- **Sheltering is a tie** (2027-01-02): the defender scores only by fighting (the turret) or by the attacker's
  mistake (the wall). Both phones need the new app.
- **System shtoots for the start and the result** (2027-01-02), instead of a bar above the messages: they stay in the
  space's history, on every device, and are pushed like messages, so meitar's own game push and Android's
  `type: 'game'` went. 🚀 moved into the compose box. Only these two go in the messages, not the moves.
