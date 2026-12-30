// meitar: the notifications service. Consumes Partzoof events and sends FCM push notifications.
import confluentKafka from '@confluentinc/kafka-javascript';
import { initFcm, isFcmReady, sendToTokens } from './fcm.js';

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
}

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
  for (const recipient of members.filter(m => m !== shtoot.userID)) {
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
    };
    if (dataSize(data) > FCM_DATA_BUDGET) data.payload = '';
    const result = await sendToTokens(tokens, data);
    // Applied when the event comes back from Partzoof, like every other change.
    for (const t of result.invalidTokens) {
      await producer.send({
        topic,
        messages: [{ key: 'fcm-token-removed', value: JSON.stringify({ email: recipient, token: t }) }],
      }).catch(err => console.error('[meitar] Failed to send fcm-token-removed:', err));
    }
  }
};

// A meitar on each site (see CLUSTER.md), so two jobs:
// - Tokens: every meitar reads the whole topic on boot, with a group of its own, and keeps every token.
// - Pushes: one consumer group shared by all meitars, so with one partition Kafka gives the shtoots to one meitar at a
//   time, and to another when it leaves or stops answering. Pushes resume from the group's committed offset, so a
//   handover skips nothing (at worst a push goes out twice). A brand-new group starts at the end.
const PUSH_GROUP = 'meitar-push';
// A meitar that comes back after a long gap doesn't push old news.
const MAX_PUSH_AGE = 60 * 60 * 1000;

// How far the token reader has got: every event before this offset is applied. A shtoot is pushed only once the
// tokens registered before it are known.
let tokensAt = -1;
let tokensMoved: () => void = () => {};
const tokensPast = async (offset: number) => {
  while (tokensAt <= offset) await new Promise<void>(resolve => { tokensMoved = resolve; });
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

  const tokenReader = kafka.consumer({ kafkaJS: { groupId: `meitar-${Math.random()}`, fromBeginning: true } });
  await tokenReader.connect();
  await tokenReader.subscribe({ topic });
  await tokenReader.run({
    eachMessage: async ({ message }) => {
      const key = message.key?.toString();
      const valueStr = message.value?.toString();
      if (key === 'fcm-token-registered' || key === 'fcm-token-removed') {
        const { email, token } = (valueStr && parse(key, valueStr)) ?? {};
        if (key === 'fcm-token-registered' && email && token) addFcmToken(email, token);
        if (key === 'fcm-token-removed' && token) removeFcmToken(email ?? null, token);
      }
      tokensAt = Number(message.offset) + 1;
      tokensMoved();
    },
  });

  // Commits after each push, not every few seconds: a meitar that dies right after a push would otherwise leave it to
  // be pushed again by the one that takes over.
  const pusher = kafka.consumer({ kafkaJS: { groupId: PUSH_GROUP, fromBeginning: false, autoCommit: false } });
  await pusher.connect();
  await pusher.subscribe({ topic });
  await pusher.run({
    eachMessage: async ({ partition, message }) => {
      const shtoot = message.key?.toString() === 'shtoot-said' && message.value
        && Date.now() - Number(message.timestamp) <= MAX_PUSH_AGE
        && parse('shtoot-said', message.value.toString());
      if (shtoot) {
        await tokensPast(Number(message.offset));
        await pushShtoot(shtoot).catch(err => console.error('[meitar] FCM push failed:', err));
      }
      await pusher.commitOffsets([{ topic, partition, offset: String(Number(message.offset) + 1) }]);
    },
  });

  // docker stop: leave the push group at once, so the other meitar takes over now rather than after a timeout.
  process.on('SIGTERM', async () => {
    console.log('[meitar] Stopping.');
    await Promise.allSettled([pusher.disconnect(), tokenReader.disconnect(), producer.disconnect()]);
    process.exit(0);
  });

  console.log('[meitar] Listening for events.');
};

start();
