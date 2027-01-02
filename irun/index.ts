// irun: the game service (see GAME.md). Takes the players' moves over a WebSocket, writes each to Partzoof as a game-*
// event in a topic of its own, and streams the events of their games back to both players. It doesn't apply the
// game's rules: every app works out the result from the events. It also says a game's start and result in the space,
// as system shtoots (shtoot-said events with the game's ID). All state comes from Partzoof events, like every
// service's.
import express from 'express';
import { createServer } from 'http';
import { randomBytes } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import confluentKafka from '@confluentinc/kafka-javascript';
import { addSigningKey, verifySession } from './auth.js';

const PORT = Number(process.env.IRUN_PORT || 4500);
const topic = 'shtootapp-events'; // boris's signing keys, and where the system shtoots go
const GAMES_TOPIC = 'shtootapp-games'; // the moves, kept for a day (see GAME.md)

const { Kafka } = confluentKafka.KafkaJS;
const kafka = new Kafka({
  kafkaJS: {
    clientId: 'irun',
    brokers: (process.env.KAFKA_BROKER || '').split(','), // one broker, or a comma-separated list (see CLUSTER.md)
    retry: { initialRetryTime: 300, retries: 50 },
  },
});

// A game ends when a member leaves, or after this long without an event (see GAME.md).
const IDLE_MS = 10 * 60 * 1000;

interface GameEvent { key: string; value: any }
interface Game {
  space: string;
  members: string[];
  events: GameEvent[];
  lastAt: number;
  said?: boolean; // its result, as a system shtoot (once per game, on this irun)
}
// The games that haven't ended, by ID, with their events in Partzoof order.
const games = new Map<string, Game>();

// A 1:1 space's two members, in ozen's normalized form (sorted, deduplicated), or null for any other space.
const membersOf = (space: unknown): string[] | null => {
  if (typeof space !== 'string' || space.length > 1024) return null;
  const members = [...new Set(space.split(',').map(m => m.trim()).filter(Boolean))].sort();
  return members.length === 2 ? members : null;
};

const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
const isRound = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 100;
const isNumber = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isScore = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 100;

// Connected players, with their emails once signed in.
const sockets = new Map<WebSocket, string | null>();
let live = false; // past the events that were in Partzoof at boot

const sendTo = (ws: WebSocket, msg: object) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};

const applyEvent = (from: string, key: string | undefined, valueStr: string | undefined) => {
  if (!key || !valueStr) return;
  if (from === topic && key === 'signing-key-published') {
    const value = parse(key, valueStr);
    if (value?.kid && value?.publicKey) addSigningKey(value.kid, value.publicKey);
    return;
  }
  if (from !== GAMES_TOPIC || !key.startsWith('game-')) return;
  const value = parse(key, valueStr);
  if (!isId(value?.game) || !Number.isSafeInteger(value?.at)) return;
  let game = games.get(value.game);
  if (!game && key === 'game-joined') {
    const members = membersOf(value.space);
    if (!members) return;
    game = { space: members.join(','), members, events: [], lastAt: value.at };
    games.set(value.game, game);
  }
  if (!game) return; // an ended game, or one never started
  game.events.push({ key, value });
  game.lastAt = value.at;
  if (live) {
    for (const [ws, email] of sockets) {
      if (email && game.members.includes(email)) sendTo(ws, { type: 'event', key, value });
    }
  }
  if (key === 'game-left') games.delete(value.game);
};

const parse = (key: string, valueStr: string) => {
  try {
    return JSON.parse(valueStr);
  } catch (err) {
    console.error(`[irun] Failed to parse ${key} event:`, err, valueStr);
    return null;
  }
};

const endIdleGames = () => {
  const now = Date.now();
  for (const [id, game] of games) if (now - game.lastAt > IDLE_MS) games.delete(id);
};

// Resolves once both topics have been read up to where they ended at boot, so irun knows boris's keys and the games
// in progress before it answers anyone.
const startConsumer = async () => {
  const admin = kafka.admin();
  await admin.connect();
  const bootEnd = new Map<string, number>(); // "topic:partition" -> its end at boot
  for (const t of [topic, GAMES_TOPIC]) {
    try {
      for (const { partition, high } of await admin.fetchTopicOffsets(t)) {
        if (Number(high) > 0) bootEnd.set(`${t}:${partition}`, Number(high));
      }
    } catch (err: any) {
      // A new Kafka has no topic until the first event: nothing to catch up on.
      if (err?.type !== 'ERR_UNKNOWN_TOPIC_OR_PART') throw err;
    }
  }
  await admin.disconnect();
  let caughtUp!: () => void;
  const ready = new Promise<void>(resolve => { caughtUp = resolve; });
  if (bootEnd.size === 0) caughtUp();

  const consumer = kafka.consumer({ kafkaJS: { groupId: `irun-${Math.random()}`, fromBeginning: true } });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic, GAMES_TOPIC] });
  await consumer.run({
    eachMessage: async ({ topic: from, partition, message }) => {
      applyEvent(from, message.key?.toString(), message.value?.toString());
      const end = bootEnd.get(`${from}:${partition}`);
      if (end !== undefined && Number(message.offset) >= end - 1) {
        bootEnd.delete(`${from}:${partition}`);
        if (bootEnd.size === 0) caughtUp();
      }
    },
  });
  await ready;
  live = true;
  endIdleGames();
};

// At most this many moves a second per connection; more are dropped.
const MOVES_PER_SECOND = 20;

const start = async () => {
  const producer = kafka.producer();
  await Promise.all([producer.connect(), startConsumer()]);
  console.log('[irun] Caught up with Partzoof.');
  setInterval(endIdleGames, 60 * 1000);

  const produce = (key: string, value: object) =>
    producer.send({ topic: GAMES_TOPIC, messages: [{ key, value: JSON.stringify(value) }] });
  // A system shtoot in the game's space, from the member it's about: ozen keeps it like any shtoot, and meitar pushes
  // it to the other member. The apps show only these two texts as system lines (see GAME.md).
  const say = (game: string, space: string, email: string, text: string) =>
    producer.send({ topic, messages: [{ key: 'shtoot-said', value: JSON.stringify(
      { ID: randomBytes(8).toString('hex'), userID: email, text, space, game }) }] });

  const app = express();
  app.get('/health', (_req, res) => {
    res.status(200).send('OK');
  });
  const server = createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  wss.on('connection', (ws) => {
    sockets.set(ws, null);
    let alive = true;
    let moves = 0;
    let window = Date.now();
    ws.on('pong', () => { alive = true; });
    // Keeps the connection open through proxies, and closes it when the other end is gone.
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30 * 1000);
    ws.on('close', () => {
      clearInterval(ping);
      sockets.delete(ws);
    });

    // Every refusal is the same, whatever the reason (see AUTH.md).
    const refuse = () => sendTo(ws, { type: 'error', message: 'Not allowed' });

    ws.on('message', async (data) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return refuse();
      }
      const email = sockets.get(ws);

      // The first message is the session token.
      if (email === null) {
        const user = msg?.type === 'auth' ? await verifySession(msg.token) : null;
        if (!user) {
          refuse();
          return ws.close(4403, 'Not allowed');
        }
        sockets.set(ws, user.email);
        sendTo(ws, { type: 'hello', now: Date.now() });
        // The events of this user's games that haven't ended, so an app that reconnects (or switches site) catches up.
        for (const game of games.values()) {
          if (game.members.includes(user.email)) game.events.forEach(e => sendTo(ws, { type: 'event', ...e }));
        }
        return;
      }
      if (email === undefined) return;

      const now = Date.now();
      if (now - window >= 1000) { window = now; moves = 0; }
      if (++moves > MOVES_PER_SECOND) return;

      try {
        if (msg?.type === 'join') {
          // A new game in a 1:1 space the sender is in, or the sender joining one that hasn't ended.
          if (msg.game == null) {
            const members = membersOf(msg.space);
            if (!members?.includes(email)) return refuse();
            const game = randomBytes(8).toString('hex');
            await produce('game-joined', { game, space: members.join(','), email, at: now });
            await say(game, members.join(','), email, 'started a game 🚀');
            return;
          }
          const game = isId(msg.game) ? games.get(msg.game) : undefined;
          if (!game?.members.includes(email)) return refuse();
          await produce('game-joined', { game: msg.game, space: game.space, email, at: now });
          return;
        }
        const game = isId(msg?.game) ? games.get(msg.game) : undefined;
        if (!game?.members.includes(email)) return refuse();
        if (msg.type === 'launch' && isRound(msg.round) && isNumber(msg.angle, 0, 90) && isNumber(msg.power, 0, 1)) {
          await produce('game-launched', { game: msg.game, round: msg.round, email, angle: msg.angle, power: msg.power, at: now });
        } else if (msg.type === 'run' && isRound(msg.round) && isNumber(msg.x, 0, 100)) {
          await produce('game-ran', { game: msg.game, round: msg.round, email, x: msg.x, at: now });
        } else if (msg.type === 'fire' && isRound(msg.round) && isNumber(msg.angle, 0, 180)) {
          await produce('game-fired', { game: msg.game, round: msg.round, email, angle: msg.angle, at: now });
        } else if (msg.type === 'result' && isScore(msg.won) && isScore(msg.lost) && msg.won > msg.lost) {
          // The winner's app says the result: irun doesn't apply the rules, so it takes its word (see GAME.md).
          if (!game.said) {
            game.said = true;
            await say(msg.game, game.space, email, `won ${msg.won}–${msg.lost} 🏆`);
          }
        } else if (msg.type === 'leave') {
          await produce('game-left', { game: msg.game, email, at: now });
        } else {
          refuse();
        }
      } catch (err) {
        console.error('[irun] Failed to produce:', err);
        sendTo(ws, { type: 'error', message: 'Try again' });
      }
    });
  });

  server.listen(PORT, () => console.log(`[irun] Listening on ${PORT}.`));
};

start().catch(err => {
  console.error('[irun] Failed to start:', err);
  process.exit(1);
});
