// ayin: the media service. Stores each shtoot's photo on disk, named by its SHA-256,
// and serves it to the members of the space it was posted in. Partzoof carries only
// the facts (who stored which file, which shtoot uses it), never the bytes. See MEDIA.md.
import express from 'express';
import confluentKafka from '@confluentinc/kafka-javascript';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { addSigningKey, verifySession, bearerToken } from './auth.js';

const PORT = Number(process.env.AYIN_PORT || 4200);
const DATA_DIR = process.env.AYIN_DATA_DIR || '/data';
// After the device has shrunk it (see MEDIA.md).
const MAX_SIZE = '5mb';
// Files are uploaded on Send, so one goes unused only if createShtoot failed after the upload.
const UNUSED_LIFETIME_MS = Number(process.env.AYIN_UNUSED_LIFETIME_MS || 24 * 60 * 60 * 1000);
const topic = 'shtootapp-events';

const { Kafka } = confluentKafka.KafkaJS;
const kafka = new Kafka({
  kafkaJS: {
    clientId: 'ayin',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: { initialRetryTime: 300, retries: 50 },
  },
});

// All state is derived from Partzoof events, in topic order.
interface Media {
  owners: Set<string>;
  // When it was last stored: unused files are deleted a day later.
  storedAt: number;
  // The spaces of the shtoots that use it ('' is Public).
  spaces: Set<string>;
}
const media = new Map<string, Media>();

const isMediaId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

const applyEvent = (key: string | undefined, valueStr: string | undefined, ts: number) => {
  if (!key || !valueStr) return;
  let value: any;
  try {
    value = JSON.parse(valueStr);
  } catch (err) {
    console.error(`[ayin] Failed to parse ${key} event:`, err, valueStr);
    return;
  }
  if (key === 'signing-key-published') {
    if (value?.kid && value?.publicKey) addSigningKey(value.kid, value.publicKey);
  } else if (key === 'media-stored') {
    const { id, owner } = value ?? {};
    if (!isMediaId(id) || typeof owner !== 'string') return;
    const m = media.get(id) ?? { owners: new Set<string>(), storedAt: ts, spaces: new Set<string>() };
    m.owners.add(owner);
    m.storedAt = ts;
    media.set(id, m);
  } else if (key === 'shtoot-said') {
    const id = value?.media?.id;
    const m = isMediaId(id) ? media.get(id) : undefined;
    // Only a file its sender stored: media-stored always comes before the shtoot, so
    // this holds on every replay. Anything else grants nobody anything.
    if (!m || !m.owners.has(value.userID)) return;
    m.spaces.add(value.space || '');
  }
};

// The owner, members of any space it was posted in, and everyone signed in for Public.
const canSee = (m: Media, email: string) =>
  m.owners.has(email) ||
  [...m.spaces].some(space => !space || space.split(',').map(e => e.trim()).includes(email));

// Resolves once the topic has been read up to where it ended at boot, so ayin knows
// boris's keys and every file's spaces before it answers anyone.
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

  const consumer = kafka.consumer({ kafkaJS: { groupId: `ayin-${Math.random()}`, fromBeginning: true } });
  await consumer.connect();
  await consumer.subscribe({ topic });
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      const ts = message.timestamp ? Number(message.timestamp) : Date.now();
      applyEvent(message.key?.toString(), message.value?.toString(), ts);
      const end = bootEnd.get(partition);
      if (end !== undefined && Number(message.offset) >= end - 1) {
        bootEnd.delete(partition);
        if (bootEnd.size === 0) caughtUp();
      }
    },
  });
  await ready;
};

const fileOf = (id: string) => path.resolve(DATA_DIR, id);

const deleteUnused = async () => {
  const cutoff = Date.now() - UNUSED_LIFETIME_MS;
  for (const [id, m] of media) {
    if (m.spaces.size > 0 || m.storedAt > cutoff) continue;
    media.delete(id);
    try {
      await fs.unlink(fileOf(id));
      console.log(`[ayin] Deleted unused ${id}.`);
    } catch (err: any) {
      // Replaying the topic finds files deleted on an earlier run.
      if (err?.code !== 'ENOENT') throw err;
    }
  }
};

const start = async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const producer = kafka.producer();
  await Promise.all([producer.connect(), startConsumer()]);
  console.log('[ayin] Caught up with Partzoof.');
  setInterval(() => deleteUnused().catch(err => console.error('[ayin] Cleanup failed:', err)), 60 * 60 * 1000);
  deleteUnused().catch(err => console.error('[ayin] Cleanup failed:', err));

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

  app.get('/health', (_req, res) => {
    res.status(200).send('OK');
  });

  // The body is the file itself. In 1:1 spaces it is already encrypted: ayin never looks inside.
  app.post('/media', express.raw({ type: () => true, limit: MAX_SIZE }), async (req, res) => {
    const user = await verifySession(bearerToken(req.headers.authorization));
    if (!user) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (body.length === 0) {
      res.status(400).json({ error: 'empty file' });
      return;
    }
    const id = createHash('sha256').update(body).digest('hex');
    // Written under a temporary name first, so a file is never seen half-written.
    const tmp = `${fileOf(id)}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, fileOf(id));
    // Applied when the event comes back from Partzoof, like every other change.
    await producer.send({
      topic,
      messages: [{ key: 'media-stored', value: JSON.stringify({ id, owner: user.email, size: body.length }) }],
    });
    res.json({ id });
  });

  app.get('/media/:id', async (req, res) => {
    const user = await verifySession(bearerToken(req.headers.authorization));
    const id = req.params.id;
    const m = isMediaId(id) ? media.get(id) : undefined;
    // A file you may not see and one that doesn't exist look the same.
    if (!user || !m || !canSee(m, user.email)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Named by its contents, so it never changes.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(fileOf(id), err => {
      if (err && !res.headersSent) res.status(403).json({ error: 'forbidden' });
    });
  });

  // Too large (over MAX_SIZE) and other body errors.
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err?.status === 413 ? 413 : 400).json({ error: err?.status === 413 ? 'too large' : 'bad request' });
  });

  app.listen(PORT, () => console.log(`[ayin] Listening on ${PORT}.`));
};

start();
