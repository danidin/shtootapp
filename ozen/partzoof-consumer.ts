import confluentKafka from '@confluentinc/kafka-javascript';
import { shtoots, eventBus, SHTOOT_ADDED, normalizeSpace } from './resolvers.js';
import { Shtoot } from './entities.js';
import { addSigningKey } from './auth.js';

const { Kafka } = confluentKafka.KafkaJS;

const kafka = new Kafka({
  kafkaJS: {
    clientId: 'ozen-consumer',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: {
      initialRetryTime: 300,
      retries: 50
    }
  }
});

const topic = 'shtootapp-events';

// All state here is derived from Partzoof events only, in topic order. POST /key sends an event and lets it come
// back here, instead of also changing this state directly.

// Replaying the topic must not add a shtoot twice.
const shtootIDs = new Set<string>();

export const publicKeys: Map<string, string> = new Map();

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
    const { media, sig, ...rest } = value;
    const shtoot: Shtoot = { ...rest, space: normalizeSpace(value.space), timestamp: ts };
    if (typeof media?.id === 'string' && /^[0-9a-f]{64}$/.test(media.id)) shtoot.media = { id: media.id };
    if (typeof sig === 'string') shtoot.sig = sig;
    shtoots.push(shtoot);
    eventBus.emit(SHTOOT_ADDED, shtoot);
    return;
  }

  if (key === 'key-created') {
    const { email, publicKey } = value ?? {};
    if (email && publicKey) publicKeys.set(email, publicKey);
    return;
  }

  if (key === 'signing-key-published') {
    const { kid, publicKey } = value ?? {};
    if (kid && publicKey) addSigningKey(kid, publicKey);
  }
};

// Resolves once the topic has been read up to where it ended at boot: until then ozen
// may not know boris's signing key, and would send signed-in clients back to sign-in.
export const startKafkaConsumer = async () => {
  const admin = kafka.admin();
  await admin.connect();
  const bootEnd = new Map<number, number>();
  try {
    for (const { partition, high } of await admin.fetchTopicOffsets(topic)) {
      if (Number(high) > 0) bootEnd.set(partition, Number(high));
    }
  } catch (err: any) {
    // A new Kafka has no topic until the first event: nothing to catch up on.
    if (err?.type !== 'ERR_UNKNOWN_TOPIC_OR_PART') throw err;
  }
  await admin.disconnect();
  let caughtUp!: () => void;
  const ready = new Promise<void>(resolve => { caughtUp = resolve; });
  if (bootEnd.size === 0) caughtUp();

  const consumer = kafka.consumer({
    kafkaJS: { groupId: `ozen-consumer-group-${Math.random()}`, fromBeginning: true }
  });

  await consumer.connect();
  await consumer.subscribe({ topic });

  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      // KafkaJS gives keys/values as Buffer or null
      const ts = message.timestamp ? Number(message.timestamp) : Date.now();
      applyEvent(message.key?.toString(), message.value?.toString(), ts);
      const end = bootEnd.get(partition);
      if (end !== undefined && Number(message.offset) >= end - 1) {
        bootEnd.delete(partition);
        if (bootEnd.size === 0) caughtUp();
      }
    }
  });

  await ready;
  console.log('🦻 ozen: Kafka consumer caught up & listening for events.');
};
