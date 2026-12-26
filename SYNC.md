# Incremental sync

Every time the app opens, and on every reconnect, it starts from nothing: the
`shtootAdded` subscription replays every shtoot the user can see, in every space,
envelopes and signatures included (about 1 to 1.5 KB each), from michaelserv over a
home upload, and the client handles them one by one. The open space's shtoots are
spread through that stream, so "Loading messages…" stays up until most of it has
arrived. The history store (see `FORWARD.md`) made opening each shtoot cheap, but
not the replay, which is now most of the wait (a few seconds on the phone) and grows
with every shtoot.

The space selector made it worse: it ran a second subscription with its own full
replay, and with no `?space` in the address (how the app opens) it picked a space
only after that replay had been quiet for half a second.

The fix: keep the list of shtoots on the device too, show it at once, and ask ozen
only for what came after the last one the device has.

## The design

### The local list

Beside the history store (which keeps what each envelope decrypted to), each device
keeps the shtoots themselves, as ozen sent them, in order:

```json
{ "ID": "...", "userID": "...", "space": "...", "text": "<plain text or envelope>",
  "timestamp": 1767000000000, "media": { "id": "..." }, "sig": "..." }
```

- In IndexedDB `shtoot-history`, a second object store `list`, in batches keyed by
  user and the position of their first shtoot (`<email>|<zero-padded position>`),
  so reading it back gives Kafka order. Each write adds what the tab has past the
  stored length (a tab's list and the stored one are both the start of the same
  history), with tabs taking turns; more than 50 batches are joined into one when
  the store is opened.
- The history store's decrypted texts are now unsealed when asked for, not all at
  load.
- Encrypted at rest with the same history key, so it's no easier to read than the
  store beside it. Group shtoots are plain text on the server anyway; they're
  encrypted here so the store needs no exceptions.
- Nothing about a shtoot changes after it's said (there are no edits or
  deletions), so entries are only ever added.

### Asking for what's new

ozen's subscription gets an optional argument:

```graphql
type Subscription {
  shtootAdded(after: ID): Shtoot!
}
```

- ozen keeps shtoots in Kafka order (one partition, rebuilt in the same order on
  every restart), so it replays only those after the one with that ID, then goes
  live as today.
- An ID ozen doesn't know (a wiped topic, a typo) replays everything, as without
  `after`. The client dedupes by ID, so correctness doesn't depend on ozen
  honoring `after`.
- Old apps don't send it, and keep getting the full replay.

### On the client

1. **Open:** read the local list (and the history store), put it in `this.shtoots`,
   and prepare the open space from it: signatures checked, envelopes opened from
   the store. The space shows before the connection is even up.
2. **Connect:** subscribe with `after` = the last ID in the list. Each shtoot that
   arrives with an ID not in the list is appended to `this.shtoots`, prepared as
   today, and written to the local list.
3. **Reconnect:** the same, from the last ID: the list is no longer cleared and
   rebuilt, so `_connectWs` loses its reset.
4. **First load on a device** (empty list): the full replay, as today, written to
   the list as it comes.

What stays as it is:

- Signatures are still checked on this device for the open space (cheap), and the
  unsigned rule and replay detection run over the whole list as now.
- Notifications are still only for shtoots newer than the connection.
- Deferred spaces and the background fill of the history store work on the list.
- Step 6 of `FORWARD.md` still asks ozen for every ID before deleting a key; with
  the list kept, they're normally all there at once.

### What the user sees

| Case | Shown |
|------|-------|
| Reopening the app, switching spaces | The space at once; new shtoots arrive below |
| Offline | The space as last synced; sending fails as today |
| First load on a device | "Loading messages…", as today |

"Loading messages…" shows only while the open space has shtoots still being
prepared, not while the connection is down: a dropped connection becomes a small
"Connecting…" line instead.

## What this doesn't cover

- **Edits and deletions**, which don't exist: adding them would need their own
  events and sync.
- **A new device** still replays everything on its first load.
- **Withholding.** ozen (or an insider) can still leave shtoots out, as today.
  Injecting a shtoot with an ID the device already has does nothing: the device
  keeps the first.

## Steps

0. **The space selector** takes shtoot-peh's list (a `shtoot-list` event) instead
   of its own subscription, and picks the space at once from a saved list.
1. **ozen: `shtootAdded(after: ID)`.** Replays from after that ID; unknown IDs
   replay everything. Deploy; old apps unaffected.
2. **The local list.** `list` store in `history.js` (read all, append), loaded at
   start into `this.shtoots`; subscribe with `after`; dedupe by ID; append and
   write new shtoots; no clearing on reconnect.
3. **The loader.** "Loading messages…" only while the open space is being
   prepared; "Connecting…" while the connection is down and the list isn't empty.
4. **Test:** reopen and space switches with a few hundred shtoots (time to first
   render, before and after), reconnects, offline start, a first load, an unknown
   `after`, and step 6's deletion with the list in place.
   Done locally with 353 shtoots: first load 555 ms, reopen 135 to 207 ms.

## Decisions

- The list is kept per user and device, encrypted with the history key, in the
  history store's database.
- Positions, not ozen's timestamps, order the list: Kafka order, as today.
- `after` takes an ID rather than a Kafka offset, so ozen's API doesn't expose
  offsets.
