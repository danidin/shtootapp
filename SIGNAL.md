# Moving 1:1 encryption to a Double Ratchet

Today each 1:1 message gets a random AES key, locked with the recipient's and the
sender's long-term RSA keys (see CLAUDE.md, "E2E Encryption"). This plan replaces
that with a Double Ratchet from an existing library rather than our own code:
Signal's **libsignal** or Matrix's **vodozemac**. Which one is still open (see
"Choosing the library").

## What we gain

| Gap today | With a Double Ratchet |
|---|---|
| One stolen private key opens every message ever sent, and Partzoof keeps them all | **Forward secrecy**: keys change as the conversation goes on |
| A stolen key keeps working until it's replaced | **Recovery**: new key exchanges lock an attacker out again |
| The server hands out public keys, and nobody can check them | **Verification** (safety numbers or emoji), and a warning when a contact's key changes |
| The sender is whoever the server says | The session proves which device sent each message |
| One device per user, moved with a PIN export | Several devices per user |
| No protection against future quantum computers | Post-quantum key agreement (libsignal now; vodozemac only with our own change) |

Out of scope: sealed sender (hiding the sender from the server). Encrypted groups
come later, with sender keys (libsignal) or Megolm (vodozemac).

## Choosing the library

Both are Rust libraries implementing a Double Ratchet.

| | **libsignal** (Signal) | **vodozemac** (Matrix) |
|---|---|---|
| License | AGPLv3: the app has to be AGPL (see below) | Apache-2.0: no conditions on Shtoot's license |
| Android | Official Java library on Maven Central | No official Java library: our own Rust → JNI wrapper, or Matrix's whole Rust SDK |
| Web | No browser build; unknown whether it can be made to work | Pure Rust and known to build for the browser (Matrix ships it inside `matrix-sdk-crypto-wasm`); a thin wrapper of our own, or a small third-party one |
| Starting a session | PQXDH: signed prekey + Kyber prekey (post-quantum) | Olm: one-time key or fallback key, three elliptic-curve exchanges; classical only |
| Ratchet | Double Ratchet + SPQR since Oct 2025 (post-quantum "Triple Ratchet") | Double Ratchet, classical only |
| Groups | Sender keys | Megolm |
| History on new devices | Not possible by design | Possible with Megolm: session keys can be handed over or backed up |
| Devices | All devices of a user can share one identity key, so safety numbers stay the same | Each device has its own keys (an account can't safely be copied); one identity per user needs a user key that signs each device (Matrix calls it cross-signing), which we'd build |
| Verification | Safety numbers built in | Emoji comparison (SAS) built in, and an encryption helper for QR device linking |
| Meant for | Signal's apps; use outside Signal is unsupported and the API can change without notice | General use; Matrix clients use it, and other projects embed it |
| Track record | Formally analysed; runs Signal | Audited by Least Authority (2022); replaced libolm across Matrix |

In short: vodozemac removes the license question and the web risk, and costs
post-quantum protection plus building more of the device layer ourselves.
libsignal is the stronger protocol, if AGPL is acceptable and either the browser
build works or Signal stays on Android only.

### What AGPL would mean

libsignal is AGPL-3.0-only. Shipping it in the app means:

- The Android app, and the web client if it loads libsignal, are licensed
  AGPLv3 as a whole. Shtoot's own code can't stay proprietary in that build.
- Every user can get the source of the version they run. The repo is already
  public but has no license file. Needed: a LICENSE file, a "Source code" link in
  the app, libsignal's notices, and a git tag per release.
- While libsignal is in the app, it can't go closed source. Our own code stays
  ours, so removing libsignal would allow relicensing.
- Anyone may fork, change and publish Shtoot, under AGPL with their source. They
  can't use our signing key, and the name can be protected.
- Servers that don't contain libsignal are unaffected. The directory stores
  public keys as bytes, so it can stay that way. If it used libsignal, its
  source would have to be offered to its users too (the network clause).
- Secrets (Firebase admin JSON, `boris/.env`, `hosts.conf`, signing keys) are
  configuration, not source, and stay private.
- Google Play accepts AGPL apps.
- Gray areas: the app links closed Google libraries (Firebase Messaging, Google
  sign-in). Signal can do this because it owns libsignal's copyright; forks like
  Molly do it too, unenforced, but it isn't clean. A future iOS app may conflict
  with the App Store's terms, as VLC did.

### About Matrix

Matrix is an open standard for federated chat (Matrix.org Foundation, since
2014): anyone runs a homeserver, servers sync rooms with each other, and many
clients (Element the best known) speak the protocol. Its design is close to
Shtoot's: rooms are like spaces, and every server keeps the room's whole history,
much like Partzoof. Using vodozemac doesn't make Shtoot part of Matrix: we'd take
only the encryption library, not its servers, accounts or federation.

### Megolm

Matrix encrypts every room message, 1:1 included, with Megolm. Olm is used only to
deliver Megolm keys privately.

```
Alice's phone starts an outbound session in the space:
  ratchet R (secret), counter i = 0, Ed25519 signing key S

  1. Share the session once, over Olm, to every device in the space:
       Olm(Bob-phone):    {R at i=0, S public}
       Olm(Bob-laptop):   {R at i=0, S public}
       Olm(Alice-laptop): ...

  2. Each message:
       key_i   = HKDF(R_i)            → AES-256 + HMAC
       payload = {session id, i, ciphertext}
       sig     = Ed25519(S, payload)  ← proves Alice's session wrote it
       R_i+1   = hash(R_i)            ← moves forward only

  R_0 → R_1 → R_2 → ... → R_99     (then a new session)
   │     │     │
  msg0  msg1  msg2
```

- One-way: R at index 5 reads message 5 and everything after it in that session,
  nothing before. Jumping ahead is cheap.
- Signed: everyone shares the key, so a MAC can't prove the sender. The signature
  can, which also means it isn't deniable.
- Rotation: a new session after about 100 messages, a week, or when someone
  leaves, so people who left can't read what comes after.

| | Olm / Double Ratchet | Megolm |
|---|---|---|
| Cost per message | One ciphertext per recipient device | One ciphertext for everyone |
| Forward secrecy | Every message | Only before the index a device holds |
| Recovery after theft | Every reply mixes in a new key exchange | At the next rotation |
| Replaying history | Each key works once: plain text must be stored | Keep R at the first index and decrypt again any time |
| History on new devices | Not possible | Hand over or back up session keys |
| Proof of sender | MAC (deniable) | Signature (not deniable) |

If we chose vodozemac, the main decision is which of the two encrypts messages:

- **Olm for every message** (Signal-like): strongest protection; history lives
  only on devices.
- **Megolm for every message** (Matrix-like): keeps Shtoot's replay model (one
  ciphertext per shtoot, decrypted again on every load, the local store becomes a
  speed-up), allows history on new devices, and encrypts group spaces the same
  way. A stolen device's stored session keys open the history they cover: better
  than today (sessions rotate and are per sender), well short of Signal.

### Post-quantum with vodozemac

Two levels:

1. **Post-quantum session setup, like PQXDH (moderate).** Each device also
   publishes an ML-KEM public key, signed with its Ed25519 key. The sender
   encapsulates to it, sends the ~1 KB ciphertext in the first message, and both
   sides mix the shared secret into the first root key with the 3DH results.
   Every later ratchet step builds on it, so recorded traffic can't be decrypted
   later without breaking ML-KEM. Partzoof keeps every ciphertext forever, so
   this "record now, decrypt later" attack is the one Shtoot is most exposed to.
   Megolm keys travel over Olm, and Megolm itself is AES-256, so groups inherit
   it.
   - Needs a fork of vodozemac (session setup has no hook for an extra secret):
     a small change, plus the message format.
   - ML-KEM from Cryspen's `libcrux-ml-kem` (formally verified, used by Signal)
     or RustCrypto's `ml-kem`. Both are permissive and build for the browser.
   - The real cost: the fork no longer matches the audited version, needs review
     (an outside one before relying on it), and upstream fixes merged by hand.
     Our sessions stop working with standard Olm, which doesn't matter to us.
2. **Post-quantum ratchet, like SPQR (hard).** Protects against a quantum
   attacker who also steals a device's state. A second ratchet with erasure-coded
   keys and formal verification: research-grade work. Signal's implementation is
   Signal's code, so borrowing it brings the license question back. Not worth
   building.

Order: plain vodozemac first, with a version number in the message format, then
level 1 as its own step.

## The problems specific to Shtoot

### 1. History is replayed, but ratchet keys can be used only once

Every client today gets the whole history from ozen on connect and decrypts it
again each time. With a Double Ratchet (libsignal, or Olm for every message), a
message key is deleted once it is used, which is the whole point of forward
secrecy. So **each device decrypts each message exactly once and keeps the plain
text locally**:

- web: IndexedDB; Android: an encrypted local database.
- On connect, the client shows stored messages and decrypts only new ones.
- A new device can't read older messages. That's Signal's behaviour too.
  (Messages from the RSA era stay readable with the imported RSA key.)

With Megolm for every message, the store is optional (see "Megolm").

This store is useful on its own (faster loading, no decrypting on every load), so
it can be built and shipped first, with the current encryption.

### 2. One owner for the session state on Android

Decrypting changes the session state. Today both the WebView and the FCM service
decrypt the same message. With a ratchet, only native code decrypts: the FCM
service, or the plugin when the app is open, decrypts, stores the plain text, and
the WebView reads it from the store. Two decrypters would break the session.

### 3. Devices

Addresses are (user, device). With libsignal, or Olm for every message, the sender
encrypts each message once per recipient device and once per their own other
devices. The shtoot's text becomes:

```json
{ "e2e": 2, "from": 1, "to": { "b@x.1": "<ciphertext>", "b@x.2": "…", "me@x.2": "…" } }
```

The size grows with the number of devices: fine for 1:1. With Megolm for every
message, it is one ciphertext plus a session id and index, and session keys go to
each device separately, over Olm, when a session starts.

Each device has its own prekeys. With libsignal, all devices of a user share one
**identity key**, moved when a device is linked, so safety numbers stay the same.
With vodozemac, each device keeps its own keys and a user key signs them.

### 4. A prekey directory

To start a session without the other person online, the sender fetches their
keys: with libsignal, the **prekey bundle** (identity key, signed prekey, Kyber
prekey, optionally a one-time prekey); with vodozemac, the device's identity keys
and a one-time or fallback key. Today ozen serves `/key/:email`, but ozen is the
shtoots service, so the directory becomes its own service (name to choose), built
like boris and ayin: it reads Partzoof and serves from memory.

Events:

- `device-registered {email, deviceId, identityKey, signedPreKey, …}`, which also
  covers rotating the signed or fallback key.
- With one-time keys: `one-time-keys-uploaded` and `one-time-key-claimed`. Each is
  handed out once, and handing one out is an event.

One-time keys can be skipped at first. Both libraries work without them (signed
prekeys or fallback keys are enough). They only protect the very first message of
a session a little more.

### 5. Photos

Unchanged: option A puts the photo's key inside the encrypted text, and that text
is now encrypted by the session.

### 6. Moving over without downgrades

- Old `{"e2e":1}` messages stay readable with the RSA key, which is kept for
  decrypting only.
- A client sends `{"e2e":2}` as soon as every recipient device has registered.
- Once someone has a registered device, nobody sends them RSA messages again.
  Otherwise an attacker could force the weaker scheme.
- The PIN export of the RSA key is replaced by device linking (QR code or a long
  secret).

## Steps

0. **Decisions and a spike.**
   - The library, the license (libsignal), Olm or Megolm for messages
     (vodozemac), and the directory's name.
   - libsignal: build its Rust protocol crate for WebAssembly; check that it runs
     in Chrome and the Android WebView, and how big it is. On Android, use
     `libsignal-android` from a Capacitor plugin: two test identities exchange a
     message. If the WebAssembly build fails: E2E 1:1 on Android only (the web
     shows "open the app to read this"), or a web client that only reads RSA-era
     messages.
   - vodozemac: a thin WebAssembly wrapper and a JNI wrapper for Android; two test
     devices exchange a message on each.
1. **Local message store** on web and Android, with the current encryption.
2. **Prekey directory service** and its events.
3. **Android sessions** in native code: register a device, encrypt, decrypt into
   the store (FCM service and plugin).
4. **Web sessions** with the WebAssembly build.
5. **Send `e2e:2`** in 1:1 spaces. Verification in the 1:1 profile, and a warning
   when a contact's key changes.
6. **Device linking**: a new device gets the identity key (libsignal) or a
   signature from the user key (vodozemac), and with Megolm, optionally the
   history's session keys.
7. **Retire RSA**: no new RSA keys, decrypt only. Remove the PIN export.
8. Later: post-quantum session setup (vodozemac level 1), and encrypted groups
   with sender keys or Megolm.

Steps 1 and 2 are the same for both libraries and can start before choosing.

## Open decisions

- **Library**: libsignal or vodozemac?
- **License** (libsignal): is moving Shtoot to AGPLv3 acceptable?
- **Web** (libsignal): our own WebAssembly build, or Signal on Android only?
- **Messages** (vodozemac): Olm for every message, or Megolm?
- **Post-quantum** (vodozemac): add level 1, or go without?
- **One-time keys**: from the start, or later?
- **Name** of the prekey directory service.
- **History on new devices**: none, or an optional transfer from a linked device?
