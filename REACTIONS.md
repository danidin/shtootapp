# Reactions and replies

A reaction is a shtoot with a `reaction` (one emoji) and a `ref` (the ID of the shtoot it reacts to). A reply is a
shtoot with text and a `ref`. Both are ordinary `shtoot-said` events, so they get everything a shtoot already has:
both sites, sync and the history store on devices (`SYNC.md`), the sender's signature over the text (`IDENTITY.md`)
and push (`FCM.md`).

## The fields

Two optional fields on `Shtoot`, `createShtoot` and the `shtoot-said` event:

| Field | What | Who checks it |
|---|---|---|
| `ref` | The ID of a shtoot in the same space | ozen, before producing |
| `reaction` | One emoji; empty removes your reaction | ozen (length), the app (one emoji) |

```json
{ "ID": "…", "userID": "…", "space": "…", "text": "", "reaction": "❤️", "ref": "<target ID>", "sig": "…" }
```

- **Plain, not encrypted, and not signed.** In 1:1 the text stays encrypted and signed as today, but `reaction` and
  `ref` are readable by the server and stored in Partzoof in the clear, so the server knows who reacted with what and
  who answered which message. It could also change either field, or add a reaction in someone's name with an unsigned
  shtoot. Accepted: the signature stays `shtoot/1` as it is.
- **`ref` is ozen's ID.** It comes from the event log, so it's the same on both sites and on every device.
- **ozen's checks** in `createShtoot`, each a `BAD_USER_INPUT` error:
  - `ref`, if given, is the ID of a shtoot ozen holds, in the same space (normalized).
  - `reaction`, if given, is at most 16 characters (an emoji with its modifiers), and comes with a `ref`.
  - A reaction (an empty one too) has no text and no photo; any other shtoot has text, a photo or both. (The first
    version required empty text with a photo, which refused every photo with a caption, and every photo in 1:1,
    whose text carries the photo's key. Fixed on 2027-01-02.)
- **A reaction can't be the target** of another reaction or a reply. ozen refuses such a `ref`.

## Rules in the app

- **One reaction per person per shtoot.** Your newest reaction to a shtoot replaces the earlier one, in event order;
  an empty `reaction` removes it. Reacting with the emoji you already have removes it (a toggle).
- **A reaction isn't a message:** it isn't listed, gets no regesh emoji, doesn't count for unread, and doesn't move its
  space in the space list.
- **Under each shtoot,** chips with each emoji and its count (`❤️ 2`). Yours is highlighted. Tapping a chip toggles
  that emoji for you.
- **A reply** shows a quote strip above its text: the original's sender and its first line (or "📷 Photo"). Tapping the
  strip scrolls to the original and flashes it. If the original isn't loaded, the strip says "Original message".
- **A reaction or reply whose target is unknown** (not loaded yet, or from a broken client) is kept. Its chips appear
  once the target arrives; a reply shows its text with the "Original message" strip.

## Gestures

| | Phones (Android, mobile web) | Computer browser |
|---|---|---|
| Reaction row | Tap the message | Click the message |
| Reply | Hold the message | Right-click the message |
| Photo viewer | Tap the photo (as today) | Click the photo (as today) |
| Copy text | Copy button in the reply strip | Drag to select (as today) |

- **The reaction row:** six emojis above the message (❤️ 😂 👍 😮 😢 🙏). Tapping one reacts and closes the row;
  tapping anywhere else closes it.
- **Replying:** holding (or right-clicking) puts a strip above the compose box with the original's first line, a
  Copy button (copies the original's full text) and ✕ to cancel. Sending sends the reply with its `ref`; the strip
  goes.
- A hold no longer selects text on phones, which is why Copy lives in the reply strip. A tap at the end of a scroll
  doesn't count: the browser already fires no click then.
- Links and the photo keep their own taps.

## Push

- **meitar** sends a reaction with `type: 'shtoot'` as today, plus `reaction` in the data. It pushes only to the
  target's sender, and only when that isn't the reactor, so the app needn't say whose message it was. An empty
  reaction (removal) is not pushed. meitar's token reader, which reads the whole topic, keeps each shtoot's sender by
  ID for this.
- **Android** (`ShtootMessagingService`): a push with a `reaction` adds the line "Danny reacted ❤️" to that space's
  notification, in the same `MessagingStyle` group as the space's messages. Nothing to decrypt.
- **Web** (`_notify`): the same line.
- **A reply** is pushed as a message, like today.

## Old apps

Apps before this change don't ask for the new fields. They show a reply as an ordinary message, and a reaction as an
empty message (and Android shows an empty push as "New message"). Only internal testers are affected; they update.

## Steps

1. **ozen:** the fields in `typeDefs.ts`, `createShtoot`'s checks, carried through in `shtoot-said` (the consumer
   already passes unknown fields through; it checks their types like `media`'s). Test: a reaction to a shtoot in another space, to a
   reaction, and with text are refused; a good one comes back on the subscription with both fields.
   **Done:** `typeDefs.ts`, `entities.ts`, `createShtoot` and the consumer. Tested locally against a throwaway Kafka:
   20 cases (reactions, replies, removals, a ZWJ emoji, public spaces, photo replies; and refused: another space,
   public from a space, to a reaction, unknown ref, with text, without ref, with a photo, too long, empty text), both
   fields on the subscription and the query, and again after a restart rebuilt ozen from the topic. Not deployed:
   it ships with step 5.
2. **peh, showing:** the subscription asks for `reaction ref`; `listed` in `history.js` keeps them, so the history
   store and sync carry them. Chips under their target, the quote strip on replies, reactions kept out of the list,
   unread, the regesh emoji and the space order. Test with reactions and replies produced by hand.
   **Done:** the subscription and `listed` carry both fields; `_reactionsByTarget`, `_chips` and `_quote` in
   `shtoot-peh.js`; reactions aren't listed, notified or counted in the space order; tapping a quote scrolls to the
   original and flashes it. There is no unread count to keep them out of. Tested in a browser with two users in a 1:1
   space: a ❤️ from each (one changed from 👍) shows `❤️ 2`, mine highlighted; a 😂 added then removed shows nothing;
   the reply's strip shows "You hello there" to the sender and the sender's email to the other; all the same after a
   reload, from the device's store.
3. **peh, sending:** the reaction row on tap, the reply strip on hold or right-click with Copy, sending with
   `reaction`/`ref`, the toggle. Test on a phone-sized window and a computer.
   **Done:** `_setUpReactions`, `_openPicker`, `_react`, `_startReply` and `_copy` in `shtoot-peh.js`. A hold is a
   500 ms touch timer, and also `contextmenu` (Android and Chrome send it for a hold; a computer for a right-click),
   whichever comes first. A reaction is sent signed with empty text, never encrypted. The list now stays where it is
   when it re-renders, unless it was at the bottom, the space changed or we just sent: otherwise our own reaction to
   an older message would jump to the bottom. Tested in a browser, a phone with touch and a computer: tap, pick,
   toggle, chip tap, Escape, hold, Copy (to the clipboard), a reply arriving encrypted and signed with its quote,
   right-click, ✕, and the scroll. Still to see on a real phone: the hold in Android's WebView.
4. **meitar and notifications:** the reaction data in the push, pushed only to the target's sender; Android's and
   the web's "reacted" line. Test: a reaction pushes once to the target's sender, a removal pushes nothing.
   **Done:** `senders` and `pushShtoot` in `meitar/index.ts`, `ShtootMessagingService` ("reacted ❤️" in place of the
   decrypted text), `_notify` in `shtoot-peh.js`. Tested meitar in its image against a throwaway Kafka, with a
   stand-in for FCM that logs what it would send: a reaction pushes only to the target's sender, with `reaction`; a
   removal, a reaction to your own shtoot and one to an unknown ID push nothing; a reply pushes as a message; a
   reaction to a shtoot from before meitar started finds its sender; in a group, only the target's sender. Android is
   compiled with the release build.
5. **Release:** deploy ozen and meitar to michaelserv and the Micro (ozen first: apps that send the fields need it),
   push peh, build Android.

## Decisions

- **A reaction is a shtoot,** not a new event: it reuses sync, the history store, both sites and push.
- **Plain fields, not inside the text:** old apps show replies normally, ozen can check the target, and meitar can
  tell a reaction apart. The cost, accepted: the server sees and could change reactions and `ref`s.
- **Not signed:** the signature format stays as it is.
- **One reaction per person per shtoot,** newest wins, empty removes.
- **Tap reacts, hold replies;** on a computer, click and right-click. Copy moves into the reply strip.
