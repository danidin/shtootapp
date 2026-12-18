import confluentKafka from '@confluentinc/kafka-javascript';
import { shtoots, eventBus, SHTOOT_ADDED, normalizeSpace } from './resolvers.js';
import { Shtoot } from './entities.js';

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
    const shtoot: Shtoot = { ...value, space: normalizeSpace(value.space), timestamp: ts };
    shtoots.push(shtoot);
    eventBus.emit(SHTOOT_ADDED, shtoot);
    return;
  }

  if (key === 'key-created') {
    const { email, publicKey } = value ?? {};
    if (email && publicKey) publicKeys.set(email, publicKey);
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
