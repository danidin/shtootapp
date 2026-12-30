# Shtoot Application

Real-time messaging/social communication application with a decentralized architecture.

## Key Components

| Component | Description |
|-----------|-------------|
| **ozen** | GraphQL backend (Apollo Server + TypeScript) with JWT auth, WebSocket subscriptions, and Kafka integration |
| **boris** | Sign-in service: trades a Google ID token for a session token signed with its private key, and announces the public key on Kafka so other services can check sessions (see `AUTH.md`) |
| **ayin** | Media service: stores each shtoot's photo on disk by its SHA-256 and serves it to the members of the space it was posted in (see `MEDIA.md`) |
| **kis** | Keys service: serves each user's identity key (`key-created`) and their devices' signed encryption keys (`device-key-published`), and publishes new ones (see `FORWARD.md`) |
| **meitar** | Notifications service: consumes `shtoot-said` and `fcm-token-*` events from Kafka and sends FCM push notifications; takes the app's token registrations at `POST`/`DELETE /fcm-token` (see `FCM.md`) |
| **regesh** | Text → emoji model, trained in Python (`regesh/train.py`) and run on the device by `peh/emoji.js`, so encrypted messages get emojis too |
| **peh** | Frontend built with vanilla Web Components - handles messaging UI, notifications, and real-time updates |
| **ozen-gateway** | Nginx reverse proxy with SSL/TLS |

## Main Features

- Real-time messaging via GraphQL WebSocket subscriptions
- Space-based privacy - messages can be public or confined to private groups
- Desktop notifications with Service Worker support
- Kafka event streaming for decentralized message handling
- JWT authentication with email-based identity
- Mobile-responsive UI
- End-to-end encryption for 1:1 messages (hybrid RSA-OAEP + AES-GCM)

## How It Works

Users post "shtoots" (messages) which can be public or within private spaces. The GraphQL server handles CRUD operations and broadcasts new messages to subscribed clients in real-time via WebSockets. Kafka is used for event streaming across the system.

## Development

Run the stack with Docker Compose:
```bash
docker-compose up
```

- Backend runs on port 4000
- Frontend serves static files from `/peh`

---

## E2E Encryption

1:1 messages use **hybrid encryption** (RSA-OAEP + AES-GCM), with private keys stored in IndexedDB and public keys distributed via Kafka events.

### How It Works
RSA-OAEP 2048-bit can only encrypt ~190 bytes directly. For messages of any length:
1. Generate random AES-256 key per message
2. Encrypt message with AES-GCM (fast, unlimited length)
3. Encrypt the AES key with recipient's RSA public key
4. Send both together

### Architecture

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│   Browser A     │     │     Kafka       │     │   Browser B     │
│                 │     │                 │     │                 │
│ ┌─────────────┐ │     │ ┌─────────────┐ │     │ ┌─────────────┐ │
│ │PrivKey(A)   │ │     │ │key-created  │ │     │ │PrivKey(B)   │ │
│ │(IndexedDB)  │ │     │ │  events     │ │     │ │(IndexedDB)  │ │
│ └─────────────┘ │     │ └─────────────┘ │     │ └─────────────┘ │
│                 │     │                 │     │                 │
│ encrypt(PubB)───┼────►│                 │────►│───decrypt(PrivB)│
└─────────────────┘     └─────────────────┘     └─────────────────┘
                              │
                        ┌─────▼─────┐
                        │    kis    │
                        │ /key/:email│
                        └───────────┘
```

### Key Files

| File | Role |
|------|------|
| `/kis/index.ts` | `/key/:email` GET and `/key` POST endpoints, built from `key-created` events (`KEYS_URL` in `peh/config.js`) |
| `/ozen/index.ts`, `partzoof-producer.ts`, `partzoof-consumer.ts` | The same endpoints, kept for apps from before kis until `FORWARD.md` step 7 |
| `/peh/crypto.js` | Web Crypto helpers — `initKeys`, `createNewKey`, `exportKeyBundle`, `importKeyBundle`. Keys are scoped per user via `keyId(userID)` = `'keypair-' + userID` |
| `/peh/envelope.js` | Version 2 envelopes: `encryptForDevices`, `keyIdOf` (see `FORWARD.md`) |
| `/peh/history.js` | The local history store: decrypted shtoots by envelope hash, and the list of shtoots for incremental sync, encrypted at rest (see `FORWARD.md`, `SYNC.md`) |
| `/peh/identity.js` | Signing shtoots with the same RSA key (RSA-PSS), checking signatures, the export code (see `IDENTITY.md`) |
| `/peh/shtoot-peh.js` | Key setup overlay on first load, encrypt on send, decrypt on receive |
| `/peh/shtoot-user.js` | Export key / Import key UI in profile sidebar |

### Message Format

Encrypted messages stored in `text` field as JSON:
```json
{
  "e2e": 1,
  "key": "<base64-RSA-encrypted-AES-key>",
  "iv": "<base64-12-byte-nonce>",
  "ct": "<base64-AES-GCM-ciphertext>"
}
```

Version 2 (`peh/envelope.js`, see `FORWARD.md`) wraps the AES key once per device key of the recipient and the sender, by key ID; clients send it when the recipient has device keys, and version 1 otherwise:
```json
{ "e2e": 2, "iv": "...", "ct": "...", "keys": { "<key ID>": "<RSA-OAEP-wrapped AES key>" } }
```

### Visual Indicators
- Encrypted messages: no icon (their first character is the regesh emoji, if any)
- Unencrypted in 1:1 space: ⚠️ red warning badge

### Key Setup (new device)

On first load, if no key exists in IndexedDB, a blocking overlay prompts the user to choose:

- **"This is my first device"** — calls `createNewKey()`, generates and publishes a fresh key pair
- **"I have Shtoot on another device"** — shows import form (blob + code)

No key is ever created silently. `initKeys()` only publishes an existing key; `createNewKey()` is the explicit first-time path.

### Key Migration (device-to-device)

Keys can be migrated from one device to another via an encrypted export blob + a 16-character code (Crockford base32, `XXXX-XXXX-XXXX-XXXX`, made by `newExportCode` in `peh/identity.js`). Old exports with a 6-digit PIN still import.

**Export (old device):** Profile sidebar → "Export key…" → copy the blob and note the code
**Import (new device):** either via the setup overlay on first load, or Profile sidebar → "Import key…"

The blob is the private key encrypted with AES-GCM using a key derived from the code via PBKDF2 (600k iterations). The private key never touches the server.

> "Generate new key…" in the profile sidebar replaces the key after a warning: older encrypted messages can't be read with the new key, contacts must accept the change (see `IDENTITY.md`), and other devices need the new key imported.

### Multi-user devices

Keys are scoped by `userID` (email) in IndexedDB — each account gets its own entry (`keypair-<userID>`). Switching Google accounts on the same device will correctly find each user's own key, or show the setup overlay if they haven't set one up yet.

### Android storage

The Android wrapper replaces `peh/crypto.js` with `android/scripts/templates/native-crypto.js`, which routes every operation through the `ShtootCrypto` Capacitor plugin. Private keys live in `EncryptedSharedPreferences` (master key in Android Keystore) instead of IndexedDB, so the native `FirebaseMessagingService` can decrypt incoming E2E 1:1 messages and post system notifications even when the WebView is suspended or the process is killed. The `key-<userID>-priv` / `key-<userID>-pub` SharedPreferences entries are the on-disk counterpart of the web's `keypair-<userID>` IndexedDB row.

### Known Limitations (v1)
- Key loss = message loss (no recovery)
- Single device per user (no multi-device sync)
- In-memory keys on server (repopulated from Kafka on restart)
- No key rotation
