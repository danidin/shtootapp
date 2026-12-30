// boris: the sign-in service. Trades a Google ID token for a Shtoot session token,
// signed with boris's private key. Other services check sessions with the public
// key, which boris announces on Partzoof. See AUTH.md.
import express from 'express';
import confluentKafka from '@confluentinc/kafka-javascript';
import { OAuth2Client } from 'google-auth-library';
import { SignJWT } from 'jose';
import { loadSigningKey } from './signing-key.js';

// The web client ID: web sign-in and Android's serverClientId both issue ID tokens for it.
const GOOGLE_CLIENT_ID = '569147176090-4t128vkfk1ki84qbf272ghjifbknvaas.apps.googleusercontent.com';
const SESSION_LIFETIME = '7d';
const PORT = Number(process.env.BORIS_PORT || 4100);
const topic = 'shtootapp-events';

const { Kafka } = confluentKafka.KafkaJS;
const kafka = new Kafka({
  kafkaJS: {
    clientId: 'boris',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: { initialRetryTime: 300, retries: 50 },
  },
});

const googleClient = new OAuth2Client();

const start = async () => {
  const key = await loadSigningKey();

  // Announce the public key, so services can check sessions without asking boris.
  // Announcing the same key again on every boot is harmless: services keep keys by kid.
  const producer = kafka.producer();
  await producer.connect();
  await producer.send({
    topic,
    messages: [{
      key: 'signing-key-published',
      value: JSON.stringify({ kid: key.kid, alg: 'EdDSA', publicKey: key.publicKey }),
    }],
  });
  console.log(`[boris] Announced signing key ${key.kid}.`);

  // Exchanges a Google ID token for a session token, or null if Google's token doesn't verify.
  // The session carries name and picture for the profile display; services trust only email.
  const createSession = async (idToken: unknown): Promise<string | null> => {
    if (typeof idToken !== 'string' || !idToken) return null;
    try {
      const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
      const p = ticket.getPayload();
      if (!p?.email || !p.email_verified) return null;
      return await new SignJWT({ email: p.email, name: p.name, picture: p.picture })
        .setProtectedHeader({ alg: 'EdDSA', kid: key.kid })
        .setIssuedAt()
        .setExpirationTime(SESSION_LIFETIME)
        .sign(key.privateKey);
    } catch {
      return null;
    }
  };

  const app = express();
  app.use(express.json());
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

  app.post('/auth', async (req, res) => {
    const token = await createSession(req.body?.credential);
    if (!token) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json({ token });
  });

  app.listen(PORT, () => console.log(`[boris] Listening on ${PORT}.`));
};

start();
