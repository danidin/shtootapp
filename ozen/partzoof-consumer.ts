import confluentKafka from '@confluentinc/kafka-javascript';
import { shtoots, eventBus, SHTOOT_ADDED } from './resolvers.js';
import { Shtoot } from './entities.js';
import { sendToTokens, isFcmReady } from './fcm.js';
import { sendFcmTokenRemovedEvent } from './partzoof-producer.js';

const { Kafka } = confluentKafka.KafkaJS;

const kafka = new Kafka({
  kafkaJS: {
    clientId: 'ozen-consumer',
    brokers: [process.env.KAFKA_BROKER || ''],
    retry: {
      initialRetryTime: 300,
      retries: 50
    }
  }
});

const topic = 'shtootapp-events';

// All state here is derived from Partzoof events only, in topic order. Writers (POST /key, invalid FCM tokens) send an
// event and let it come back here, instead of also changing this state directly.

// Replaying the topic must not add a shtoot twice.
const shtootIDs = new Set<string>();

export const publicKeys: Map<string, string> = new Map();
export const fcmTokens: Map<string, Set<string>> = new Map();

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

const applyEvent = (key: string | undefined, valueStr: string | undefined, ts: number) => {
  if (!key || !valueStr) return;
  let value: any;
  try {
    value = JSON.parse(valueStr);
  } catch (err) {
    console.error(`[Kafka] Failed to parse ${key} event:`, err, valueStr);
    return;
  }

  if (key === 'shtoot-said') {
    if (!value?.ID || shtootIDs.has(value.ID)) return;
    shtootIDs.add(value.ID);
    const shtoot: Shtoot = { ...value, timestamp: ts };
    shtoots.push(shtoot);
    eventBus.emit(SHTOOT_ADDED, shtoot);
    return;
  }

  const { email, publicKey, token } = value ?? {};
  if (key === 'key-created') {
    if (email && publicKey) publicKeys.set(email, publicKey);
  } else if (key === 'fcm-token-registered') {
    if (email && token) addFcmToken(email, token);
  } else if (key === 'fcm-token-removed') {
    if (token) removeFcmToken(email ?? null, token);
  }
};

export const pushShtootToRecipients = async (shtoot: Shtoot) => {
  if (!isFcmReady() || !shtoot.space) return;
  const members = shtoot.space.split(',').map(s => s.trim()).filter(Boolean);
  const recipients = members.filter(m => m !== shtoot.userID);
  for (const recipient of recipients) {
    const tokens = Array.from(fcmTokens.get(recipient) || []);
    if (tokens.length === 0) continue;
    const result = await sendToTokens(tokens, {
      type: 'shtoot',
      shtootId: shtoot.ID,
      senderID: shtoot.userID,
      space: shtoot.space,
      targetUser: recipient,
      payload: shtoot.text,
    });
    // Applied when the event comes back from Partzoof, like every other change.
    for (const t of result.invalidTokens) {
      await sendFcmTokenRemovedEvent(recipient, t).catch(() => {});
    }
  }
};

export const startKafkaConsumer = async () => {
  const consumer = kafka.consumer({
    kafkaJS: { groupId: `ozen-consumer-group-${Math.random()}`, fromBeginning: true }
  });

  await consumer.connect();
  await consumer.subscribe({ topic });

  await consumer.run({
    eachMessage: async ({ message }) => {
      // KafkaJS gives keys/values as Buffer or null
      const ts = message.timestamp ? Number(message.timestamp) : Date.now();
      applyEvent(message.key?.toString(), message.value?.toString(), ts);
    }
  });

  console.log('🦻 ozen: Kafka consumer ready & listening for events.');
};
