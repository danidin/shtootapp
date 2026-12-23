# Media: one photo per shtoot

A shtoot can carry one photo. The bytes live in a new service, **ayin** (eye), on
michaelserv's disk. Partzoof carries only small events that point to them: who
stored which file, and which shtoot it belongs to. Images only to start.

## Why not put the photos in Kafka

- Every service replays the whole topic when it starts. ozen keeps every shtoot in
  memory and sends each WebSocket client the full history on connect, so every page
  load would download every photo ever sent.
- Kafka's default limit is 1 MB per message, base64 adds a third, and the topic is
  kept forever.
- Partzoof stays the source of truth for the facts. The events name each file by
  its SHA-256, so the stored bytes can always be checked against them.

## Flow

```
pick photo ─► shrink + re-encode on the device (preview in the compose box)
   │
   ├─► [1:1 space: encrypt the file with a new AES key]
   │
   ├─► POST ayin.shtoot.net/media (boris session) ─► stores bytes as <sha256>
   │                                               └─► media-stored {id, owner, size}
   │
 Send ─► createShtoot(text, space, mediaId) ─► shtoot-said {..., media: {id}}
                                              (ayin grants the space only if
                                               the sender stored the file)

show ─► GET ayin.shtoot.net/media/:id (boris session) ─► [decrypt] ─► blob URL ─► <img>
```

## ayin (new service, port 4200, `ayin.shtoot.net`)

- **Upload** `POST /media`: the body is the file (at most 5 MB after shrinking).
  The session is checked with the keys boris announces, exactly like ozen. ayin
  stores the bytes on a Docker volume under their SHA-256, which is also the
  file's `id`, and produces `media-stored {id, owner, size}`. ayin doesn't look
  inside the file: in 1:1 spaces it is encrypted.
- **Download** `GET /media/:id`: ayin consumes `shtoot-said` to learn which space
  each file was attached to. It serves the file to members of those spaces (to
  everyone signed in, for Public), and to its owner. Everyone else gets 403, the
  same as a file that doesn't exist.
- **Only your own files**: a `shtoot-said` grants its space access to a file only
  if its sender stored that file. `media-stored` is produced before the shtoot is
  created, so it is always earlier in the topic and the check gives the same
  answer on every replay. (This relies on `shtootapp-events` having one
  partition: event types are the message keys, so with more partitions the two
  events could be read in either order.) Files are immutable, so responses are
  `Cache-Control: private, max-age=31536000, immutable`.
- **Never attached**: files are uploaded as soon as they are picked, so one is left
  over when the photo is removed or never sent, or `createShtoot` fails. ayin
  deletes files that no shtoot has used a day after they were stored.
- Like boris, ayin never calls another service. It reads Partzoof and serves
  only after it has caught up.

## ozen

- `type Shtoot` gets `media: Media` (`type Media { id: ID! }`).
  `createShtoot(text, space, mediaId)` puts `media: {id}` in `shtoot-said`.
- ozen passes the id through without checking it: ayin decides who may see the
  file (above). Doing the check in ozen could race: ozen might not have read
  `media-stored` yet when the client calls `createShtoot` right after uploading.
- `text` may be empty when there is a photo.

## Encrypted 1:1 spaces

- The client encrypts the shrunk file with a new AES-256-GCM key (WebCrypto, which
  also works in the Android WebView), uploads the ciphertext, and puts the key
  inside the message's encrypted text. With a photo, the plaintext is JSON:
  `{"t": "<text>", "mk": "<file key>", "miv": "<file IV>"}`. Messages without a
  photo are unchanged.
- The existing envelope (`encryptForSpace` on the web, the `ShtootCrypto` plugin
  on Android) carries that JSON like any other text, so no crypto plugin changes
  are needed.
- Showing it: decrypt the text as today, fetch the file from ayin, decrypt it
  with `mk`/`miv`, show it as a blob URL. ayin only ever sees ciphertext.

## Client (peh)

- **Compose box**: the textarea's border moves to a box that holds a preview of
  the photo, the borderless textarea, and the attach button. The button sits at
  the end of the text: on the right for English, on the left for Hebrew,
  following what is typed (`:has(textarea:dir(rtl))`). The preview is a small
  thumbnail with ✕ to remove it; picking another photo replaces it.
- **Picking**: `<input type="file" accept="image/*">`. On Android this offers the
  gallery or the camera.
- **Shrinking**: a picked photo shows in the box at once. Behind it, it is drawn
  to a canvas at most 1600 px on its longer side and re-encoded as JPEG (quality
  0.85). This keeps
  files small and drops EXIF, including GPS location. The upload starts right
  after (encrypted in 1:1 spaces), so Send rarely waits for it.
- **Send**: wait for the upload if it's still going (the button shows
  "Sending…"), then `createShtoot`, then clear the box. A photo without text is
  allowed.
- **Messages**: the photo shows in the bubble (fits the width, at most about
  300 px tall) with a placeholder while it loads. Tapping it opens it full size.
  Fetched photos are kept as blob URLs for the page's lifetime.
- Later, if wanted: paste (Ctrl+V) or drop an image on the box.

## meitar and Android notifications

- `shtoot-said` carries `media` in the clear (only its id), so meitar adds
  `hasMedia` to the FCM data.
- `ShtootMessagingService`: with `hasMedia`, an encrypted message's plaintext is
  the JSON above, so the notification shows `t`, or "📷 Photo" when there is no
  text. Unencrypted messages show their text, or "📷 Photo".

## Deploying

- DNS: `ayin` CNAME to the same target as `ozen` and `boris`.
- michaelserv: ayin in `michaelserv/docker-compose.yml` with a named volume for
  the files, a `{$AYIN_HOST}` site in the Caddyfile, `AYIN_HOST` in
  `michaelserv/.env`, and ayin in `deploy.sh`.
- Backups: the files can't be rebuilt from Partzoof, so the volume needs backing
  up, like Kafka's (not set up yet for either).

## Order

1. ayin, with tests against a local Kafka. Done (not deployed).
2. ozen: `media` on shtoots. Done (not deployed).
3. Client: compose box, shrinking, upload, showing photos, unencrypted spaces. Done (not pushed: needs ozen and ayin deployed first).
4. Encrypted 1:1 photos. Done (not pushed).
5. meitar and Android notifications; Android build. Done (not deployed; Android v26 built).
6. Deploy (DNS, Caddy, volume). Done 2026-12-23: ayin on michaelserv, client pushed, Android v26.
