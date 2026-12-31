import express from 'express';
import { ApolloServer, AuthenticationError } from 'apollo-server-express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { useServer } from 'graphql-ws/use/ws';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { typeDefs } from './typeDefs.js';
import { resolvers } from './resolvers.js';
import { startKafkaConsumer } from './partzoof-consumer.js';
import { startKafkaProducer, partzoofReachable } from './partzoof-producer.js';
import { verifySession, bearerToken } from './auth.js';

const PROTOCOL = process.env.OZEN_PROTOCOL;
const WS_PROTOCOL = process.env.OZEN_WS_PROTOCOL;
const HOSTNAME = process.env.OZEN_HOST;
const PORT = process.env.OZEN_PORT;

const startServer = async () => {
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

  // The app checks this to choose a site (see CLUSTER.md): fails when ozen can't reach Partzoof.
  app.get('/health', (req: any, res: any) => {
    if (partzoofReachable()) res.status(200).send('OK');
    else res.status(503).send('Partzoof unreachable');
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
