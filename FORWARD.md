# Forward secrecy

Today one RSA key per user opens every 1:1 shtoot ever sent to them, and the whole
history sits in Kafka. So anyone who saves Kafka (an insider, a backup) and later
gets that key (a stolen phone, a leaked export blob with its code) reads
everything, past and future, until the user generates a new key.

Forward secrecy means a key that leaks today doesn't open what was sent before it.
Signal gets it per message with the Double Ratchet (see `SIGNAL.md`). This plan
gets it per 48 hours, with much less machinery, by building on signed shtoots (see
`IDENTITY.md`): each device has its own encryption key, replaces it every 48 hours and
deletes the old one.

## The design

### Two kinds of key

```
identity key  (today's RSA key: shared by the user's devices, never rotates,
   │           trusted on first use and checked by comparing codes)
   │
   ├── signs every shtoot                       (as today)
   └── signs each device's encryption key ──►  device key: phone, rotates every 48h
                                           ──►  device key: web, rotates every 48h
```

- **Identity key**: the existing RSA key pair (`keypair-<userID>` on the web,
  `key-<userID>-priv` on Android), moved between devices by the export blob as
  today. It keeps signing shtoots and, new, signs device keys. Nothing changes for
  contacts: the keys they've accepted, and the verification codes, stay valid.
  After this plan it no longer receives new messages.
- **Device key**: an RSA-OAEP-2048 key pair made by each device, never exported,
  replaced every 48 hours. Same algorithm as today so the encryption code on the web
  and in `CryptoStore.java` is reused (X25519 would be smaller; see Later).

Because a device key is signed by the identity key, clients can take device keys
from the server without asking: an insider can withhold one or replay an old one,
but can't add one they hold. The key-change box stays for identity keys only.

Why a key per device and not one shared rotating key: a shared key has to reach
the other devices either encrypted to something long-lived (the identity key, so a
leak of it opens every key from Kafka) or derived from a shared secret by
hashing (so whoever gets the secret once, from a leaked export blob, reads every
future message silently). A device key is never exported, so an export blob holds
only the identity key, and reading future messages takes publishing a device key,
which shows.

### kis, the keys service

Keys aren't shtoots, so they leave ozen for a new service, **kis** (`kis.shtoot.net`).
It isn't trusted with anything: identity keys are checked by trust on first use and
codes, device keys by their signatures. And it isn't boris, which holds the session
signing key and stays as small as possible.

kis is Kafka served back over HTTP, like the rest:

- It consumes `shtootapp-events` from the beginning: `key-created` (identity keys,
  as ozen does today), `device-key-published`, and `signing-key-published` to check
  sessions (as ayin does, `ayin/auth.ts`).
- `GET /key/:email`: the identity key, as ozen serves it today.
- `POST /key`: publish an identity key (signed-in user, own email only; one
  generic 403 otherwise). Produces `key-created`, applied when it comes back.
- `GET /keys/:email`: the device keys.
- `POST /keys`: publish a device key, same session check. Produces
  `device-key-published`.

Nothing is copied: kis rebuilds the same identity keys from the same events. ozen
keeps its `/key` endpoints until apps older than the switch are gone, then drops
them with `publicKeys` and `sendKeyCreatedEvent`.

### Publishing a device key

Each device picks a random ID once (16 bytes, base64) and stores it with its keys.
It signs, with RSA-PSS like a shtoot:

```json
["device-key/1", "<email>", "<device ID>", "<public key, base64 spki>", <ms>]
```

and posts it to kis, which produces it to Kafka and keeps the latest one per
(email, device):

```json
key: device-key-published
{ "email": "...", "device": "<device ID>", "publicKey": "...", "at": 1767000000000, "sig": "<base64>" }
```

`GET /keys/:email` returns all of them. A client uses a device key only if:

- the signature verifies against an identity key it has accepted for that email;
- the signing identity key is the latest one accepted for that email (a replaced
  identity key no longer vouches for devices: messages to come follow the new one);
- its `at` is no older than one it has seen for that device (the client remembers
  the latest `at` per device, so an insider can't bring back a replaced key);
- it is less than 30 days old: a device that hasn't come online in a month drops
  out by itself, so lost devices need no "remove device" button.

### Encrypting

A new envelope, version 2. The message key is wrapped once for each valid device
key of the recipient **and** of the sender (so the sender's other devices can read
it too, which `senderKey` does today):

```json
{ "e2e": 2, "iv": "...", "ct": "...",
  "keys": { "<key ID>": "<AES key, RSA-OAEP-wrapped to that device key>", ... } }
```

- Key ID: the first 9 bytes of SHA-256 of the device's public key, base64 (12
  characters). A device finds its wrap by its own key IDs, current and previous.
- The photo key still travels inside the encrypted text (`{t, mk, miv}`).
- If the recipient has no valid device key (an app from before this plan), the
  client sends version 1 to their identity key, as today. No forward secrecy for
  that message, but nothing breaks.
- The signature is unchanged: it covers the envelope as sent.

### Rotating and deleting

- When the app opens, and every hour while it stays open, a device whose current
  key is over 48 hours old makes a new one (same device ID), publishes it, and
  keeps the old private key as "previous". Opening tries the current key, then
  any previous one.
- A previous key is deleted once it was replaced over 48 hours ago, which gives
  senders with a stale copy time to catch up, and only once everything sent to it
  is in the history store: the client asks ozen for the IDs of every shtoot the
  user can see, waits until the history replay has brought them all, opens and
  stores each one wrapped to the old key, waits for the store to be written, and
  then deletes. If any of that fails, it tries again in an hour. So a stolen device
  key opens at most about four days of messages, and only those wrapped to that
  device.
- Deleting is the point: without it this is just more keys.

### Keeping history readable

Once old device keys are gone, Kafka's copy of older messages can't be decrypted
again. So each device keeps its own copy of what it has decrypted:

- After decrypting a shtoot, version 1 or 2, the client stores what it decrypted
  to (the text, or `{t, mk, miv}` with a photo) in a local history store, by the
  SHA-256 of the envelope, so the entry belongs to that exact ciphertext whatever
  ID it comes with. Entries are encrypted at rest with an AES key kept beside the
  device's other keys: a non-extractable Web Crypto key in IndexedDB on the web;
  on Android, a key in `CryptoStore` (Keystore-protected), handed to the WebView
  at load and imported non-extractable.
- When loading, it reads the store first and decrypts only what's missing. This
  also stops the full decrypt on every load and space switch.
- Shtoots in spaces that aren't open are decrypted and stored in the background,
  so the store has everything before step 6 deletes a key.
- Version 1 is stored too, so "Generate new key…" loses no history on a device:
  older messages come from the store, not the old key.

### What the user sees

| Case | Shown |
|------|-------|
| Version 2 shtoot this device can read (now or from its store) | As today |
| Version 2 shtoot sent before this device existed, or while it was offline over 30 days | "🔒 Sent before this device was set up" |
| Version 1 shtoot | As today (identity key) |
| Unknown envelope version (an old app seeing version 2) | "🔒 Update Shtoot to read this", never the raw JSON |

No new buttons. Rotation is silent.

## What this doesn't cover

- **Old history.** Version 1 shtoots already in Kafka stay readable by whoever gets
  the identity key, which is never deleted. "Generate new key…" is the only way to
  cut them off, and it loses them for the user too.
- **The identity key itself.** Whoever steals it can sign a device key of their
  own and read new messages, until the user generates a new identity key and
  contacts accept it. Signal has the same limit for its identity key.
- **Per-message secrecy.** Messages inside 48 hours share a key. The Double Ratchet
  in `SIGNAL.md` closes that.
- **A thief with the unlocked device** reads its local history store, as with any
  messenger that keeps history.
- **Groups**, which aren't encrypted at all yet.

## Risks to check

- **FCM payload size.** meitar sends the whole `text` as FCM data, capped at 4 KB.
  Each RSA wrap is 344 characters, so four devices take about 1.4 KB before the
  message itself. Checked in step 4: with four device keys, texts up to about 1,500
  characters fit. Longer ones go without the payload (the notification says "New
  message"): FCM refuses oversized data as an invalid argument, which meitar took
  for a dead token and removed, so before this a long message cost the recipient
  their notifications.
- **Android native decryption.** `FirebaseMessagingService` must look up the
  device key by key ID, including the previous key.
- **Two tabs on one browser** share the IndexedDB keys: rotation must happen in
  one of them only (a lock, or compare-and-set in IndexedDB).

## Steps

1. **Unknown envelope versions show the placeholder.** Client only, released first
   so that by step 4 old apps don't print version 2 envelopes as raw JSON.
   Released in v39: "🔒 Update Shtoot to read this", in the list and in
   notifications.
2. **kis.** The service with `GET /key/:email` and `POST /key`, in docker-compose,
   `deploy.sh` and Caddy; a `kis` CNAME. The client (web and Android) uses kis for
   identity keys. Check that kis returns the same key as ozen for every user.
   Built: `kis/`, `KEYS_URL` in `peh/config.js`.
3. **Device keys, published and checked.** kis: `POST /keys`,
   `device-key-published`, `GET /keys/:email`. Client: device ID, device key, the
   signed statement, fetching and checking contacts' and its own device keys.
   Android: generate and store device keys in `CryptoStore`. No encryption change
   yet; test that forged, replayed and expired device keys are refused.
   Built: `ensureDeviceKey` and `signDeviceKey` in `crypto.js` (and the Android
   version), `checkDeviceKeys` in `identity.js`, `_publishDeviceKey` and
   `_deviceKeys` in `shtoot-peh.js`. Until step 6 replaces keys, a device signs its
   key again with a new time each week, so it doesn't drop out after 30 days. kis
   forgets a user's device keys when their identity key changes; each device then
   signs its key again with the new one.
4. **Version 2 encryption.** Encrypt to all valid device keys, fall back to version
   1, decrypt by key ID on the web, in the WebView on Android and in the FCM
   service. Check the FCM size.
   Built: `peh/envelope.js` (`encryptForDevices`, `keyIdOf`), version 2 in
   `decryptMessage` and `CryptoStore.decryptEnvelope`, `_encrypt` in
   `shtoot-peh.js`, and meitar's size limit.
5. **The local history store.** Store decrypted shtoots (both versions); read it
   first; fill it in the background for spaces that aren't open. "Generate new
   key…" then says history stays on your devices.
   Built: `peh/history.js`, `historyKey` in `crypto.js` (and the Android version,
   from `CryptoStore`), `_open` and the background fill in `shtoot-peh.js`.
6. **Rotation and deletion.** A new key every 48 hours, the previous key deleted
   48 hours later, device keys over 30 days ignored. Test with the clock moved
   forward.
   Built: rotation in `ensureDeviceKey` and `CryptoStore.ensureDeviceKey`,
   `retiringDeviceKeys` and `dropDeviceKeys` on both, `_keepDeviceKey` and
   `_retireDeviceKeys` in `shtoot-peh.js`, `settled()` in `history.js`.
7. **ozen drops `/key`**, once no app older than step 2 is in use. Done 2026-12-31: apps older than v40 can no longer
   publish or look up keys.

## Later

- **Link a device**, in place of the export blob and code. The new device shows a
  QR code with its device key; an existing device scans it and sends the identity
  key encrypted to that device key, through kis. Nothing to copy by hand, and no
  blob to leak, which is today the likeliest way the identity key gets out.
- Copying the history store to a new device (encrypted to its device key).
- A "Your devices" list in the profile, from `GET /keys/<me>`, so a device key
  published by someone holding the identity key is seen.
- X25519 device keys: 32-byte keys, about 80 characters per wrap instead of 344.
- The Double Ratchet, for per-message secrecy (`SIGNAL.md`).

## Decisions

- Rotation period: 48 hours, previous key kept 48 hours (and until what was sent
  to it is stored).
- Device keys older than 30 days are ignored.
- A key per device, not one shared rotating key (see Two kinds of key).
- Keys move from ozen to a new service, kis; not boris, which holds the session
  signing key.
