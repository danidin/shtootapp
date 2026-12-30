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

const start = async () => {
  initFcm();
  await producer.connect();

  // Every boot replays the whole topic to rebuild the tokens, but pushes only shtoots past the end it had at boot.
  // Shtoots said while meitar is down get no push.
  const admin = kafka.admin();
  await admin.connect();
  const liveFrom = new Map<number, number>();
  for (const { partition, high } of await admin.fetchTopicOffsets(topic)) liveFrom.set(partition, Number(high));
  await admin.disconnect();

  const consumer = kafka.consumer({
    kafkaJS: { groupId: `meitar-${Math.random()}`, fromBeginning: true },
  });
  await consumer.connect();
  await consumer.subscribe({ topic });
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      const key = message.key?.toString();
      const valueStr = message.value?.toString();
      if (!key || !valueStr) return;
      let value: any;
      try {
        value = JSON.parse(valueStr);
      } catch (err) {
        console.error(`[meitar] Failed to parse ${key} event:`, err, valueStr);
        return;
      }
      const { email, token } = value ?? {};
      if (key === 'fcm-token-registered') {
        if (email && token) addFcmToken(email, token);
      } else if (key === 'fcm-token-removed') {
        if (token) removeFcmToken(email ?? null, token);
      } else if (key === 'shtoot-said') {
        if (Number(message.offset) < (liveFrom.get(partition) ?? 0)) return;
        // Not awaited, so a slow FCM call doesn't hold up the next events.
        pushShtoot(value).catch(err => console.error('[meitar] FCM push failed:', err));
      }
    },
  });

  console.log('[meitar] Listening for events.');
};

start();
