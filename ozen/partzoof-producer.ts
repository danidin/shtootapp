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
};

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

export const sendKeyCreatedEvent = async (email: string, publicKey: string) => {
  await producer.send({
    topic,
    messages: [{ key: 'key-created', value: JSON.stringify({ email, publicKey }) }],
  });
};

export const sendFcmTokenRegisteredEvent = async (email: string, token: string) => {
  await producer.send({
    topic,
    messages: [{ key: 'fcm-token-registered', value: JSON.stringify({ email, token }) }],
  });
};

export const sendFcmTokenRemovedEvent = async (email: string | null, token: string) => {
  await producer.send({
    topic,
    messages: [{ key: 'fcm-token-removed', value: JSON.stringify({ email, token }) }],
  });
};

export { producer };
