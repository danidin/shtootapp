// The missile game's rules (see GAME.md): a game's state as a plain function of its events, the same in every app, so
// there's no referee. No DOM here: tests/game-rules.test.mjs runs it in Node.

export const WORLD = {
  width: 100, // the street, from x = 0 to 100
  launcherX: -20, // off the left edge
  shelters: 2,
  shelterWidth: 6,
  shelterGap: 10, // at least this between two shelters
  startNear: 7, // the defender starts this far from the nearest shelter, or more,
  startFar: 11, //   and no more than this: even the quickest shot leaves time to get there
  speed: 5, // the defender, per second
  blast: 8, // the explosion as drawn: anyone out of a shelter at the impact is hit, wherever it lands
  g: 4, // gravity, street units per second²
  minAngle: 25,
  maxAngle: 75,
};
export const SIREN_MS = 1500; // between the launch and lift-off
export const ROUND_GAP_MS = 4000; // between an impact and the next round
export const IDLE_MS = 10 * 60 * 1000; // a game with no event for this long has ended
export const WIN = 3;

// A 32-bit hash of a string (FNV-1a), and a small seeded generator (mulberry32): the same numbers on every device.
const hash = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Where the shelters are (their centres) and where the defender starts, in a round of a game, and a number from 0 to 1
// for the app to pick who runs with.
export function layout(game, round) {
  const rnd = random(hash(`${game}/${round}`));
  const half = WORLD.shelterWidth / 2;
  let shelters = [];
  for (let tries = 0; shelters.length < WORLD.shelters && tries < 1000; tries++) {
    const x = half + rnd() * (WORLD.width - WORLD.shelterWidth);
    if (shelters.every(s => Math.abs(s - x) >= WORLD.shelterWidth + WORLD.shelterGap)) shelters.push(x);
  }
  shelters.sort((a, b) => a - b);
  const clear = (x) => Math.min(...shelters.map(s => Math.abs(s - x) - half));
  const off = (x) => Math.max(WORLD.startNear - clear(x), clear(x) - WORLD.startFar, 0);
  // The spot nearest to that range, if no random one is in it.
  let start = null, best = 0;
  for (let tries = 0; tries < 200; tries++) {
    const x = rnd() * WORLD.width;
    if (off(x) === 0) { start = x; break; }
    if (off(x) < off(best)) best = x;
  }
  return { shelters, start: start ?? best, look: rnd() };
}

export const inShelter = (shelters, x) => shelters.some(s => Math.abs(s - x) <= WORLD.shelterWidth / 2);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// A launch: power 0–1 is where it lands along the street, the angle (degrees) how high it flies there. Returns where
// it lands, how long it flies (ms), and its speed and angle for drawing the arc.
export function flight(angle, power) {
  const theta = clamp(angle, WORLD.minAngle, WORLD.maxAngle) * Math.PI / 180;
  const impactX = clamp(power, 0, 1) * WORLD.width;
  const range = impactX - WORLD.launcherX;
  const v = Math.sqrt(range * WORLD.g / Math.sin(2 * theta));
  return { impactX, duration: 2 * v * Math.sin(theta) / WORLD.g * 1000, v, theta };
}

// The missile at time t (ms) of a launch, or null before lift-off and after impact.
export function missileAt(launch, t) {
  const s = (t - launch.liftoff) / 1000;
  if (s < 0 || t > launch.impact) return null;
  const { v, theta } = launch;
  return {
    x: WORLD.launcherX + v * Math.cos(theta) * s,
    y: v * Math.sin(theta) * s - WORLD.g * s * s / 2,
  };
}

// The defender at time t: from start, running towards each run's target from the moment it was sent.
export function defenderAt(start, runs, t) {
  let x = start, from = -Infinity, target = start;
  for (const run of runs) {
    if (run.at > t) break;
    x = step(x, target, (run.at - from) / 1000);
    from = run.at;
    target = run.x;
  }
  return step(x, target, (t - from) / 1000);
}
const step = (x, target, seconds) => {
  if (!(seconds > 0)) return x;
  const d = WORLD.speed * seconds;
  return Math.abs(target - x) <= d ? target : x + Math.sign(target - x) * d;
};

// The state of a game at time now, from its events in Partzoof order ({ key, value } as irun sends them):
//   phase: 'waiting' (for the second member) | 'aiming' | 'flying' | 'result' (between rounds) | 'over' | 'ended'
// with the members (the first joiner first), the current round, its attacker and defender, the score, the round's
// layout, launch and runs, each finished round's result, and the winner once someone has WIN points.
export function gameState(events, now) {
  const state = {
    game: null, space: null, members: [], phase: 'waiting', round: 0, attacker: null, defender: null,
    score: {}, layout: null, launch: null, runs: [], results: [], winner: null, startedAt: null, lastAt: null,
  };
  let roundStart = null;

  // Works out every round that ended before time t: each ends at its impact, and the next starts ROUND_GAP_MS later.
  const settle = (t) => {
    while (state.launch && state.launch.impact <= t && !state.winner) {
      const { impactX, impact } = state.launch;
      const x = defenderAt(state.layout.start, state.runs, impact);
      const sheltered = inShelter(state.layout.shelters, x);
      const hit = !sheltered;
      // With the round's layout, launch and runs, to show it while the next one waits.
      state.results.push({ round: state.round, attacker: state.attacker, hit, sheltered, impactX, defenderX: x,
        layout: state.layout, launch: state.launch, runs: state.runs });
      const scorer = hit ? state.attacker : state.defender;
      state.score[scorer] = (state.score[scorer] || 0) + 1;
      if (state.score[scorer] >= WIN) {
        state.winner = scorer;
        break;
      }
      startRound(state.round + 1, impact + ROUND_GAP_MS);
    }
  };
  const startRound = (round, at) => {
    state.round = round;
    roundStart = at;
    // The first joiner attacks in odd rounds.
    [state.attacker, state.defender] = round % 2 ? state.members : [state.members[1], state.members[0]];
    state.layout = layout(state.game, round);
    state.launch = null;
    state.runs = [];
  };

  for (const { key, value } of events) {
    if (state.phase === 'ended' || state.winner) break;
    if (!value || typeof value.at !== 'number') continue;
    if (state.game === null) {
      if (key !== 'game-joined') continue;
      state.game = value.game;
      state.space = value.space;
    }
    if (value.game !== state.game) continue;
    settle(value.at);
    if (state.winner) break;
    state.lastAt = value.at;
    if (key === 'game-left') {
      state.phase = 'ended';
      break;
    }
    if (key === 'game-joined') {
      if (!state.members.includes(value.email) && state.members.length < 2) {
        state.members.push(value.email);
        if (state.members.length === 2) {
          state.startedAt = value.at;
          startRound(1, value.at);
        }
      }
    } else if (key === 'game-launched') {
      if (state.round && !state.launch && value.round === state.round && value.email === state.attacker &&
        value.at >= roundStart) {
        const f = flight(value.angle, value.power);
        state.launch = { at: value.at, liftoff: value.at + SIREN_MS, impact: value.at + SIREN_MS + f.duration,
          angle: value.angle, power: value.power, ...f };
      }
    } else if (key === 'game-ran') {
      // Only once the siren has started, and before the impact: no waiting in a shelter.
      if (state.launch && value.round === state.round && value.email === state.defender &&
        value.at >= state.launch.at && value.at < state.launch.impact && typeof value.x === 'number') {
        state.runs.push({ at: value.at, x: clamp(value.x, 0, WORLD.width) });
        state.runs.sort((a, b) => a.at - b.at); // the two sites' clocks can differ by a few ms
      }
    }
  }
  if (state.phase !== 'ended') settle(now);
  if (state.phase === 'ended') return state;
  if (state.winner) state.phase = 'over';
  else if (state.lastAt !== null && now - Math.max(state.lastAt, state.launch?.impact ?? 0) > IDLE_MS) state.phase = 'ended';
  else if (state.members.length < 2) state.phase = 'waiting';
  else if (now < roundStart) state.phase = 'result';
  else state.phase = state.launch ? 'flying' : 'aiming';
  return state;
}
