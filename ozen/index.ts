import express from 'express';
import { ApolloServer, AuthenticationError } from 'apollo-server-express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { useServer } from 'graphql-ws/use/ws';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { typeDefs } from './typeDefs.js';
import { resolvers } from './resolvers.js';
import { startKafkaConsumer, publicKeys } from './partzoof-consumer.js';
import { startKafkaProducer, sendKeyCreatedEvent } from './partzoof-producer.js';
import { createSession, verifySession, bearerToken } from './auth.js';
import { initFcm } from './fcm.js';

const PROTOCOL = process.env.OZEN_PROTOCOL;
const WS_PROTOCOL = process.env.OZEN_WS_PROTOCOL;
const HOSTNAME = process.env.OZEN_HOST;
const PORT = process.env.OZEN_PORT;

const startServer = async () => {
  initFcm();
  await Promise.all([
    startKafkaConsumer(),
    startKafkaProducer(),
  ]);
  
  const app = express();
  app.use(express.json());
  app.use((req: any, res: any, next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/health', (req: any, res: any) => {
    res.status(200).send('OK');
  });

  app.get('/key/:email', (req: any, res: any) => {
    const publicKey = publicKeys.get(req.params.email) || null;
    res.json({ publicKey });
  });

  app.post('/key', async (req: any, res: any) => {
    const { email, publicKey } = req.body;
    if (!email || !publicKey) {
      return res.status(400).json({ error: 'email and publicKey required' });
    }
    const user = await verifySession(bearerToken(req.headers.authorization));
    if (!user || user.email !== email) {
      return res.status(403).json({ error: 'forbidden' });
    }
    // Applied when the event comes back from Partzoof, the source of truth.
    await sendKeyCreatedEvent(email, publicKey);
    res.json({ ok: true });
  });

  // Sign-in: trades a Google ID token for an ozen session token.
  app.post('/auth', async (req: any, res: any) => {
    const token = await createSession(req.body?.credential);
    if (!token) {
      return res.status(403).json({ error: 'forbidden' });
    }
    res.json({ token });
  });

  const schema = makeExecutableSchema({ typeDefs, resolvers });

  const isDev = process.env.NODE_ENV === 'development';

  const server = new ApolloServer({
    schema,
    introspection: isDev,
    plugins: isDev ? [] : [
      {
        async serverWillStart() {
          return {
            async renderLandingPage() {
              return { html: '<html><body>Not found</body></html>' };
            },
          };
        },
      },
    ],
    context: async ({ req }) => {
      const user = await verifySession(bearerToken(req.headers.authorization));
      if (!user) {
        throw new AuthenticationError('Authentication required');
      }
      return { user };
    },
   });

  await server.start();
  server.applyMiddleware({ app, path: '/graphql', cors: false });
  
  const httpServer = createServer(app);

  const wsServer = new WebSocketServer({
    server: httpServer,
    path: '/graphql',
  });

  useServer({
    schema,
    // Returning false closes the socket with 4403, which sends the client back to sign-in.
    onConnect: async (ctx) => !!(await verifySession(bearerToken(ctx.connectionParams?.Authorization))),
    context: async (ctx) => ({ user: await verifySession(bearerToken(ctx.connectionParams?.Authorization)) }),
  }, wsServer);

  httpServer.listen(PORT, () => {
    console.log(`🦻 ozen GraphQL server ready at ${PROTOCOL}://${HOSTNAME}:${PORT}/graphql`);
    console.log(`🦻 Subscriptions ready at ${WS_PROTOCOL}://${HOSTNAME}:${PORT}/graphql`);
  });
};

startServer();
