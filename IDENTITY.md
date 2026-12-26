# Signed shtoots

Today nothing proves who wrote a shtoot. `userID` is whatever ozen puts in the
event, and an E2E envelope can be built by anyone, since it only uses public keys.
So an insider (anyone who controls michaelserv, Kafka, boris's signing key or ozen)
can:

- write a `shtoot-said` event "from" anyone, in any space, encrypted or not;
- swap a user's public key (`key-created`, or what `/key/:email` returns) and read
  and re-encrypt 1:1 messages in the middle, with nobody noticing;
- mint a session for anyone with boris's key and post through the normal API.

Server checks don't help: the insider runs them. The fix is a key that only the
user's devices hold, and that the other person's device remembers.

## The design

**Sign every shtoot with the user's existing RSA key.** The same RSA-2048 key pair
that decrypts (RSA-OAEP) also signs, with **RSA-PSS** (SHA-256, MGF1-SHA-256, salt
32 bytes). Using one RSA key for OAEP and PSS is proven safe (Haber and Pinkas,
2001). One key means nothing new to create, move, back up or verify, and every
device that has a key can sign at once.

- Web: Web Crypto ties a key to one algorithm, so at load the stored private key is
  exported (`pkcs8`) and imported a second time as RSA-PSS for `sign`. Keys made
  before export support are non-extractable and can't sign; "Generate new key…"
  replaces one (step 6).
- Android: the `ShtootCrypto` plugin's `sign` method signs with the same stored key
  (`SHA256withRSA/PSS`, whose defaults, MGF1-SHA-256 and a 32-byte salt, match the
  web).
- Before sending, the client checks the signature against its own public key, and
  sends the shtoot unsigned if it doesn't verify, rather than flagged for everyone.
- Shared code, which needs only public keys, is in `peh/identity.js`.

### What is signed

The client builds the exact string it signs, in a fixed order:

```json
["shtoot/1", "<sender email>", "<space, normalized>", "<text>", "<mediaId or empty>", <client ms>, "<nonce>"]
```

- `text` is what goes to ozen: the plain text, or the E2E envelope in 1:1.
- The space is signed in ozen's normalized form (sorted, deduplicated, as in
  `shtoot-add-contact.js`), so a signed shtoot can't be moved to another space.
- The client time and a random nonce make each signature unique. ozen's ID and
  timestamp are chosen by the server, so they aren't signed. A copy of a signed
  shtoot replayed in the same space has the same nonce, and clients show it once.

### Where the signature travels

A new optional field, `sig`, on `createShtoot` and `Shtoot`:

```json
{ "v": 1, "at": 1767000000000, "n": "<16 random bytes, base64>", "s": "<RSA-PSS signature, base64>" }
```

ozen passes it through unchecked into the `shtoot-said` event, as it does
`mediaId`. Old clients ignore it.

### Remembering keys

- Each client keeps, per signed-in user, the public key it first saw for each
  contact (trust on first use), and any it accepted later, the latest last
  (`known-keys:<email>` in localStorage; public keys only). Its own key is always
  accepted.
- **Verifying a shtoot** uses any accepted key, so older shtoots stay valid after
  a change. If ozen now returns a different key, the client keeps the accepted
  ones until the user accepts the change.
- **Encrypting** in 1:1 uses the latest accepted key. If `/key/:email` returns a
  different key, sending is blocked ("<contact>'s key changed. Accept it above to
  send.") until the user accepts the new key. This closes the silent key swap for
  anyone you've talked to before. Notes to yourself use your own key, with no
  lookup.
- A box above the compose box shows each member of the space whose key changed,
  with an "Accept new key" button. It appears on entering the space, and as soon as
  a shtoot from them fails its check.
- A key change has an honest cause too: the contact reset their key ("This is my
  first device" again). The box says so and asks to check with them.

### What the user sees

| Shtoot | Shown as |
|---|---|
| Valid signature from the remembered key | As today |
| No signature, from a sender with no valid signed shtoot earlier in history (messages from before this change, and senders on old apps) | As today, no mark |
| No signature, after a valid signed shtoot from the same sender, in any space | The text, then the same red warning |
| Signature doesn't verify, or the key isn't the remembered one | The text, then a red warning at its end: "Couldn't verify who sent this" |

The ⚠️ for unencrypted messages in 1:1 stays.

### Verification code

A code made from both public keys: `SHA-512("shtoot-code/1\n" + the two keys,
sorted, joined by "\n")`, shown as 12 groups of 5 digits (each from 5 bytes of the
hash, mod 100000), the same on both sides. The two people compare it in person or
on a call. Matching codes mean no insider swapped a key, including at first
contact, which remembering keys alone can't catch.

- In a 1:1 space, the profile sidebar has "Compare codes with <contact>…", for our
  key and the latest one accepted for them.
- The key-change box shows the code with the new key, to compare before accepting.

## What this doesn't cover

- **Insiders who change the web client's code** (GitHub Pages) can still steal
  keys. The Android app is delivered signed by Play.
- **Notifications on Android** aren't verified: the FCM service shows what it
  decrypts. It could verify later (step 7), once it can rebuild the signed string
  and has the remembered keys.
- **Old messages** stay unsigned.
- **Deniability**: a signature proves authorship to anyone, not only to the
  recipient.
- **Key export**: a leaked blob plus its code gives both decryption and signing.
  The code is now 16 random characters (80 bits) instead of a 6-digit PIN, so the
  blob alone can't be cracked.
- Forward secrecy and the rest of `SIGNAL.md` are unchanged. When we move to a
  new scheme, the RSA key signs the new identity key, so remembered keys carry
  over without new warnings.

## Steps

1. **ozen**: `sig: String` on `Shtoot` and `createShtoot`, passed through to the
   event. Deploy first; nothing else changes. Code done 2026-12-26, not yet
   deployed.
2. **Signing**:
   - web `crypto.js`: `signShtoot(stored, fields)` (RSA-PSS key imported from
     `pkcs8` once);
   - Android: `ShtootCrypto.sign`, and `native-crypto.js` to match;
   - `shtoot-peh.js` sends `sig` with every shtoot, in every space.
   Code done 2026-12-26, not yet released.
3. **Verifying**: fetch and remember each sender's key, verify on arrival, the
   marks above, drop replayed nonces.
   Code done 2026-12-26, not yet released.
4. **Encrypting to the remembered key**, the key-change warning and accepting a
   change. Code done 2026-12-26, not yet released.
5. **Verification code** in the profile sidebar and the key-change box. Code done
   2026-12-26, not yet released.
6. **Generate new key…** in the profile sidebar, for everyone, after a warning box:
   older encrypted messages can't be read with the new key, contacts must accept
   it, other devices need it imported. It replaced the export flow's offer to
   regenerate non-extractable keys, which no current key needs (and which deleted
   the key without making a new one). Code done 2026-12-26, not yet released.
7. Later: the FCM service verifies before notifying.

Done with step 2: the export's 6-digit PIN became a 16-character code from
`crypto.getRandomValues` (Crockford base32, `XXXX-XXXX-XXXX-XXXX`; typing it in
lower case, with spaces, or with O for 0 and I or L for 1 still works). Old exports
with a 6-digit PIN still import.

## Decisions

- Unsigned messages: no mark, unless the sender has a valid signed shtoot earlier
  in history. An insider can only add to the end of history, so a fake left
  unsigned comes after the sender's real signed shtoots and is flagged. The client
  finds each sender's first valid signature across all spaces (usually one check
  per sender); the rest of a space is checked when it's opened.
- Bad signatures: the text stays, with a red warning at its end.
- Key change: sending is blocked until the user accepts the new key.
