import confluentKafka from '@confluentinc/kafka-javascript';
import { Shtoot } from './entities.js';

const { Kafka } = confluentKafka.KafkaJS;

const kafka = new Kafka({
  kafkaJS: {
    clientId: 'ozen-producer',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: {
      initialRetryTime: 300,
      retries: 50
    }
  }
});

const topic = 'shtootapp-events';

const producer = kafka.producer();

export const startKafkaProducer = async () => {
  await producer.connect();
  watchPartzoof();
};

// Whether ozen can reach Partzoof's partition leader, which writes go to: asked every 10 s. ozen can be up and
// serving what it has while it can't write, for example on michaelserv with only the tunnel to OCI down (see
// CLUSTER.md); /health says so, and the app moves to the other site.
const CHECK_EVERY = 10_000;
const CHECK_TIMEOUT = 5_000;
const UNREACHABLE_AFTER = 30_000;
let reachedAt = Date.now();

const watchPartzoof = async () => {
  const admin = kafka.admin();
  await admin.connect().catch(() => {});
  setInterval(async () => {
    try {
      await Promise.race([
        admin.fetchTopicOffsets(topic),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT)),
      ]);
      reachedAt = Date.now();
    } catch (_) {
      // Counted by reachedAt not moving.
    }
  }, CHECK_EVERY);
};

export const partzoofReachable = () => Date.now() - reachedAt < UNREACHABLE_AFTER;

export const sendShtootSaidEvent = async (shtoot: Omit<Shtoot, 'timestamp'>) => {
  await producer.send({
    topic,
    messages: [
      {
        key: 'shtoot-said',
        value: JSON.stringify(shtoot),
      },
    ],
  });
};

export { producer };
