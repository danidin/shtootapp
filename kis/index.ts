// kis: the keys service. Serves each user's public identity key, which encrypts 1:1
// shtoots to them and checks their signatures (see IDENTITY.md), and their devices'
// keys (see FORWARD.md). kis isn't trusted with any of it: clients check keys
// themselves. All state comes from Partzoof events, like every service's.
import express from 'express';
import confluentKafka from '@confluentinc/kafka-javascript';
import { addSigningKey, verifySession, bearerToken } from './auth.js';

const PORT = Number(process.env.KIS_PORT || 4300);
const topic = 'shtootapp-events';

const { Kafka } = confluentKafka.KafkaJS;
const kafka = new Kafka({
  kafkaJS: {
    clientId: 'kis',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: { initialRetryTime: 300, retries: 50 },
  },
});

// Each user's latest identity key (base64 spki), by email.
const identityKeys = new Map<string, string>();

// Each user's device keys (see FORWARD.md), by email, then by device ID: the statement
// as the device signed it. kis doesn't check signatures; clients do.
interface DeviceKey {
  device: string;
  publicKey: string;
  at: number;
  sig: string;
}
const deviceKeys = new Map<string, Map<string, DeviceKey>>();

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDeviceKey = (v: any): v is DeviceKey =>
  isText(v?.device, 64) && isText(v?.publicKey, 1024) && isText(v?.sig, 1024) && Number.isSafeInteger(v?.at);

const applyEvent = (key: string | undefined, valueStr: string | undefined) => {
  if (!key || !valueStr) return;
  let value: any;
  try {
    value = JSON.parse(valueStr);
  } catch (err) {
    console.error(`[kis] Failed to parse ${key} event:`, err, valueStr);
    return;
  }
  if (key === 'signing-key-published') {
    if (value?.kid && value?.publicKey) addSigningKey(value.kid, value.publicKey);
  } else if (key === 'key-created') {
    const { email, publicKey } = value ?? {};
    if (typeof email === 'string' && typeof publicKey === 'string' && email && publicKey) {
      // A new identity key no longer vouches for the old one's device keys: each
      // device signs its key again with the new one.
      if (identityKeys.has(email) && identityKeys.get(email) !== publicKey) deviceKeys.delete(email);
      identityKeys.set(email, publicKey);
    }
  } else if (key === 'device-key-published') {
    const { email, device, publicKey, at, sig } = value ?? {};
    if (typeof email !== 'string' || !isDeviceKey({ device, publicKey, at, sig })) return;
    const devices = deviceKeys.get(email) ?? new Map<string, DeviceKey>();
    // The newest per device, whatever order they arrive in.
    if ((devices.get(device)?.at ?? -Infinity) > at) return;
    devices.set(device, { device, publicKey, at, sig });
    deviceKeys.set(email, devices);
  }
};

// Resolves once the topic has been read up to where it ended at boot, so kis has
// every key before it answers anyone: a missing key would look like a user without one.
const startConsumer = async () => {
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

  const consumer = kafka.consumer({ kafkaJS: { groupId: `kis-${Math.random()}`, fromBeginning: true } });
  await consumer.connect();
  await consumer.subscribe({ topic });
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      applyEvent(message.key?.toString(), message.value?.toString());
      const end = bootEnd.get(partition);
      if (end !== undefined && Number(message.offset) >= end - 1) {
        bootEnd.delete(partition);
        if (bootEnd.size === 0) caughtUp();
      }
    },
  });
  await ready;
};

const start = async () => {
  const producer = kafka.producer();
  await Promise.all([producer.connect(), startConsumer()]);
  console.log('[kis] Caught up with Partzoof.');

  const app = express();
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).send('OK');
  });

  // Public, like a phone book: anyone may encrypt to anyone.
  app.get('/key/:email', (req, res) => {
    res.json({ publicKey: identityKeys.get(req.params.email) || null });
  });

  app.post('/key', async (req, res) => {
    const { email, publicKey } = req.body ?? {};
    if (typeof email !== 'string' || typeof publicKey !== 'string' || !email || !publicKey) {
      res.status(400).json({ error: 'email and publicKey required' });
      return;
    }
    const user = await verifySession(bearerToken(req.headers.authorization));
    if (!user || user.email !== email) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    // Applied when the event comes back from Partzoof, the source of truth.
    await producer.send({
      topic,
      messages: [{ key: 'key-created', value: JSON.stringify({ email, publicKey }) }],
    });
    res.json({ ok: true });
  });

  app.get('/keys/:email', (req, res) => {
    res.json({ devices: [...(deviceKeys.get(req.params.email)?.values() ?? [])] });
  });

  app.post('/keys', async (req, res) => {
    const { email, device, publicKey, at, sig } = req.body ?? {};
    if (typeof email !== 'string' || !email || !isDeviceKey({ device, publicKey, at, sig })) {
      res.status(400).json({ error: 'email, device, publicKey, at and sig required' });
      return;
    }
    const user = await verifySession(bearerToken(req.headers.authorization));
    if (!user || user.email !== email) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    // Applied when the event comes back from Partzoof, the source of truth.
    await producer.send({
      topic,
      messages: [{ key: 'device-key-published', value: JSON.stringify({ email, device, publicKey, at, sig }) }],
    });
    res.json({ ok: true });
  });

  // Bad JSON and other body errors.
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err?.status === 413 ? 413 : 400).json({ error: err?.status === 413 ? 'too large' : 'bad request' });
  });

  app.listen(PORT, () => console.log(`[kis] Listening on ${PORT}.`));
};

start();
