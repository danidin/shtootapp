// meitar: the notifications service. Consumes Partzoof events and sends FCM push notifications (shtoots, reactions and
// game invites), and takes the app's FCM token registrations (see FCM.md).
import express from 'express';
import confluentKafka from '@confluentinc/kafka-javascript';
import { initFcm, isFcmReady, sendToTokens } from './fcm.js';
import { addSigningKey, verifySession, bearerToken } from './auth.js';

const PORT = Number(process.env.MEITAR_PORT || 4400);

const { Kafka } = confluentKafka.KafkaJS;

const kafka = new Kafka({
  kafkaJS: {
    clientId: 'meitar',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: { initialRetryTime: 300, retries: 50 },
  },
});

const topic = 'shtootapp-events';
const producer = kafka.producer();

// FCM tokens per email, derived from fcm-token-* events only.
const fcmTokens: Map<string, Set<string>> = new Map();

const addFcmToken = (email: string, token: string) => {
  let set = fcmTokens.get(email);
  if (!set) {
    set = new Set();
    fcmTokens.set(email, set);
  }
  set.add(token);
};

const removeFcmToken = (email: string | null, token: string) => {
  if (email) {
    fcmTokens.get(email)?.delete(token);
    return;
  }
  for (const set of fcmTokens.values()) set.delete(token);
};

interface Shtoot {
  ID: string;
  userID: string;
  text: string;
  space?: string;
  // A photo in ayin (see MEDIA.md). Only its id: meitar never sees the photo.
  media?: { id: string };
  // A reaction (empty: removed) to the shtoot ref names, or the shtoot a reply answers (see REACTIONS.md).
  reaction?: string;
  ref?: string;
}

// Who sent each shtoot, by ID, read by the token reader: a reaction is pushed to the sender of the shtoot it's for.
const senders = new Map<string, string>();

// The game's moves are in a topic of their own (see GAME.md).
const GAMES_TOPIC = 'shtootapp-games';
// The offset of the game-joined event that started each game, read by the token reader: only that one sends the
// invite.
const gameStarts = new Map<string, number>();
// An invite more than this old when meitar reads it isn't pushed: the game has likely been given up on.
const MAX_INVITE_AGE = 60 * 1000;

// FCM refuses data over 4096 bytes as an invalid argument, which sendToTokens takes
// for a dead token and removes. So a payload that would go over is left out (with
// room to spare), and the app says "New message" (or "📷 Photo") instead. Encrypted
// payloads grow with the number of devices (see FORWARD.md).
const FCM_DATA_BUDGET = 3800;
const dataSize = (data: Record<string, string>) =>
  Object.entries(data).reduce((n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(v), 0);

// A space is a comma-separated list of member emails. Public shtoots (no space) aren't pushed.
const pushShtoot = async (shtoot: Shtoot) => {
  if (!isFcmReady() || !shtoot.space) return;
  const members = shtoot.space.split(',').map(s => s.trim()).filter(Boolean);
  let recipients = members.filter(m => m !== shtoot.userID);
  // A reaction goes only to the sender of the shtoot it's for, unless that's the reactor; a removal goes to nobody.
  const reaction = typeof shtoot.reaction === 'string' ? shtoot.reaction : null;
  if (reaction !== null) {
    const owner = shtoot.ref ? senders.get(shtoot.ref) : undefined;
    recipients = reaction && owner && recipients.includes(owner) ? [owner] : [];
  }
  for (const recipient of recipients) {
    const tokens = Array.from(fcmTokens.get(recipient) || []);
    if (tokens.length === 0) continue;
    const data: Record<string, string> = {
      type: 'shtoot',
      shtootId: shtoot.ID,
      senderID: shtoot.userID,
      space: shtoot.space,
      targetUser: recipient,
      payload: shtoot.text,
      // FCM data values are strings. Tells the app to say "📷 Photo", and that an
      // encrypted payload decrypts to {t, mk, miv} rather than plain text.
      hasMedia: shtoot.media ? '1' : '',
      // The app says "reacted ❤️" (see REACTIONS.md).
      reaction: reaction ?? '',
    };
    if (dataSize(data) > FCM_DATA_BUDGET) data.payload = '';
    await sendPush(recipient, tokens, data);
  }
};

// "Danny wants to play 🚀" to the other member of the 1:1 space a game was started in.
const pushGame = async (value: any) => {
  if (!isFcmReady() || typeof value?.space !== 'string' || typeof value?.email !== 'string') return;
  const members: string[] = value.space.split(',').map((m: string) => m.trim()).filter(Boolean);
  for (const recipient of members.filter(m => m !== value.email)) {
    const tokens = Array.from(fcmTokens.get(recipient) || []);
    if (tokens.length === 0) continue;
    await sendPush(recipient, tokens,
      { type: 'game', game: String(value.game), senderID: value.email, space: value.space, targetUser: recipient });
  }
};

const sendPush = async (recipient: string, tokens: string[], data: Record<string, string>) => {
  const result = await sendToTokens(tokens, data);
  // Applied when the event comes back from Partzoof, like every other change.
  for (const t of result.invalidTokens) {
    await producer.send({
      topic,
      messages: [{ key: 'fcm-token-removed', value: JSON.stringify({ email: recipient, token: t }) }],
    }).catch(err => console.error('[meitar] Failed to send fcm-token-removed:', err));
  }
};

// A meitar on each site (see CLUSTER.md), so two jobs:
// - Tokens: every meitar reads the whole topic on boot (and the games topic, for invites), with a group of its own,
//   and keeps every token.
// - Pushes: one consumer group shared by all meitars, so with one partition Kafka gives the shtoots to one meitar at a
//   time, and to another when it leaves or stops answering. Pushes resume from the group's committed offset, so a
//   handover skips nothing (at worst a push goes out twice). A brand-new group starts at the end.
const PUSH_GROUP = 'meitar-push';
// A meitar that comes back after a long gap doesn't push old news.
const MAX_PUSH_AGE = 60 * 60 * 1000;

// How far the token reader has got in each topic: every event before this offset is applied. A shtoot is pushed only
// once the tokens registered before it are known (and the senders of every shtoot up to there), an invite once the
// game's first join is.
const readAt = new Map<string, number>();
let waiting: (() => void)[] = [];
const readMoved = () => {
  const woken = waiting;
  waiting = [];
  woken.forEach(resolve => resolve());
};
const readPast = async (from: string, offset: number) => {
  while ((readAt.get(from) ?? -1) <= offset) await new Promise<void>(resolve => waiting.push(resolve));
};

const parse = (key: string, valueStr: string) => {
  try {
    return JSON.parse(valueStr);
  } catch (err) {
    console.error(`[meitar] Failed to parse ${key} event:`, err, valueStr);
    return null;
  }
};

const start = async () => {
  initFcm();
  await producer.connect();

  // Registrations are taken once the token reader has read what was in the topic at boot, so boris's signing keys
  // are known.
  const admin = kafka.admin();
  await admin.connect();
  const bootEnd = Number((await admin.fetchTopicOffsets(topic))[0]?.high ?? 0);
  await admin.disconnect();

  const tokenReader = kafka.consumer({ kafkaJS: { groupId: `meitar-${Math.random()}`, fromBeginning: true } });
  await tokenReader.connect();
  await tokenReader.subscribe({ topics: [topic, GAMES_TOPIC] });
  await tokenReader.run({
    eachMessage: async ({ topic: from, message }) => {
      const key = message.key?.toString();
      const valueStr = message.value?.toString();
      if (key === 'fcm-token-registered' || key === 'fcm-token-removed') {
        const { email, token } = (valueStr && parse(key, valueStr)) ?? {};
        if (key === 'fcm-token-registered' && email && token) addFcmToken(email, token);
        if (key === 'fcm-token-removed' && token) removeFcmToken(email ?? null, token);
      } else if (key === 'shtoot-said') {
        const value = valueStr && parse(key, valueStr);
        if (typeof value?.ID === 'string' && typeof value?.userID === 'string') senders.set(value.ID, value.userID);
      } else if (from === GAMES_TOPIC && key === 'game-joined') {
        const value = valueStr && parse(key, valueStr);
        const game = value?.game;
        if (typeof game === 'string' && !gameStarts.has(game)) gameStarts.set(game, Number(message.offset));
      } else if (key === 'signing-key-published') {
        const value = valueStr && parse(key, valueStr);
        if (value?.kid && value?.publicKey) addSigningKey(value.kid, value.publicKey);
      }
      readAt.set(from, Number(message.offset) + 1);
      readMoved();
    },
  });

  // Commits after each push, not every few seconds: a meitar that dies right after a push would otherwise leave it to
  // be pushed again by the one that takes over.
  const pusher = kafka.consumer({ kafkaJS: { groupId: PUSH_GROUP, fromBeginning: false, autoCommit: false } });
  await pusher.connect();
  await pusher.subscribe({ topics: [topic, GAMES_TOPIC] });
  await pusher.run({
    eachMessage: async ({ topic: from, partition, message }) => {
      const shtoot = from === topic && message.key?.toString() === 'shtoot-said' && message.value
        && Date.now() - Number(message.timestamp) <= MAX_PUSH_AGE
        && parse('shtoot-said', message.value.toString());
      if (shtoot) {
        await readPast(topic, Number(message.offset));
        await pushShtoot(shtoot).catch(err => console.error('[meitar] FCM push failed:', err));
      }
      const invite = from === GAMES_TOPIC && message.key?.toString() === 'game-joined' && message.value &&
        Date.now() - Number(message.timestamp) <= MAX_INVITE_AGE && parse('game-joined', message.value.toString());
      if (invite) {
        await readPast(GAMES_TOPIC, Number(message.offset));
        if (gameStarts.get(invite.game) === Number(message.offset)) {
          await pushGame(invite).catch(err => console.error('[meitar] FCM push failed:', err));
        }
      }
      await pusher.commitOffsets([{ topic: from, partition, offset: String(Number(message.offset) + 1) }]);
    },
  });

  // docker stop: leave the push group at once, so the other meitar takes over now rather than after a timeout.
  process.on('SIGTERM', async () => {
    console.log('[meitar] Stopping.');
    await Promise.allSettled([pusher.disconnect(), tokenReader.disconnect(), producer.disconnect()]);
    process.exit(0);
  });

  console.log('[meitar] Listening for events.');

  if (bootEnd > 0) await readPast(topic, bootEnd - 1);
  serve();
};

const isToken = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024;

// POST /fcm-token {token} registers this device's token for the session's user; DELETE /fcm-token {token} (on Log
// Out) removes it. Both only send the event: tokens change when it comes back from Partzoof, like everything else.
const serve = () => {
  const app = express();
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });
  app.use(express.json({ limit: '4kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).send('OK');
  });

  for (const [method, key] of [['post', 'fcm-token-registered'], ['delete', 'fcm-token-removed']] as const) {
    app[method]('/fcm-token', async (req, res) => {
      const { token } = req.body ?? {};
      if (!isToken(token)) {
        res.status(400).json({ error: 'token required' });
        return;
      }
      const user = await verifySession(bearerToken(req.headers.authorization));
      if (!user) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      await producer.send({ topic, messages: [{ key, value: JSON.stringify({ email: user.email, token }) }] });
      res.json({ ok: true });
    });
  }

  // Bad JSON and other body errors.
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err?.status === 413 ? 413 : 400).json({ error: err?.status === 413 ? 'too large' : 'bad request' });
  });

  app.listen(PORT, () => console.log(`[meitar] Taking FCM tokens on ${PORT}.`));
};

start();
