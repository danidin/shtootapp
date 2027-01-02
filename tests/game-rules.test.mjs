// The missile game's rules (peh/game-rules.js, see GAME.md). Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORLD, SIREN_MS, ROUND_GAP_MS, IDLE_MS, WIN, RELOAD_MS, layout, flight, missileAt, defenderAt, inShelter, shotAt,
  gameState } from '../peh/game-rules.js';

const A = 'a@t', B = 'b@t', G = '0123456789abcdef';
const ev = (key, value) => ({ key, value: { game: G, ...value } });
const joined = (email, at) => ev('game-joined', { space: `${A},${B}`, email, at });
const launched = (email, round, angle, power, at) => ev('game-launched', { round, email, angle, power, at });
const ran = (email, round, x, at) => ev('game-ran', { round, email, x, at });
const start = [joined(A, 1000), joined(B, 2000)]; // the game starts at 2000; A attacks round 1

test('layout: the same on every device, shelters and the turret apart and on the street, the start near a shelter but not in it', () => {
  assert.deepEqual(layout(G, 1), layout(G, 1));
  assert.notDeepEqual(layout(G, 1), layout(G, 2));
  let relaxed = 0;
  for (let i = 0; i < 2000; i++) {
    const { shelters, turret, start } = layout(`game${i}`, 1 + (i % 7));
    assert.equal(shelters.length, WORLD.shelters);
    assert.ok(turret >= WORLD.turretWidth / 2 && turret <= WORLD.width - WORLD.turretWidth / 2);
    for (const s of shelters) assert.ok(Math.abs(s - turret) >= (WORLD.shelterWidth + WORLD.turretWidth) / 2 + WORLD.shelterGap);
    for (const s of shelters) assert.ok(s >= WORLD.shelterWidth / 2 && s <= WORLD.width - WORLD.shelterWidth / 2);
    for (let j = 1; j < shelters.length; j++) assert.ok(shelters[j] - shelters[j - 1] >= WORLD.shelterWidth + WORLD.shelterGap);
    assert.ok(start >= 0 && start <= WORLD.width);
    const clear = Math.min(...shelters.map(s => Math.abs(s - start) - WORLD.shelterWidth / 2));
    if (clear < WORLD.startNear || clear > WORLD.startFar) relaxed++;
    assert.ok(clear > 0, 'never starts in a shelter');
  }
  assert.ok(relaxed < 2000 * 0.02, `start out of range in ${relaxed} of 2000`);
  const { look } = layout(G, 1);
  assert.ok(look >= 0 && look < 1);
});

test('flight: lands where power says, 2–15 s, and the arc ends on the ground there', () => {
  let min = Infinity, max = 0;
  for (let angle = 0; angle <= 90; angle += 5) {
    for (let power = 0; power <= 1; power += 0.05) {
      const f = flight(angle, power);
      assert.ok(Math.abs(f.impactX - power * WORLD.width) < 1e-9);
      min = Math.min(min, f.duration);
      max = Math.max(max, f.duration);
      const launch = { liftoff: 0, impact: f.duration, ...f };
      const end = missileAt(launch, f.duration);
      assert.ok(Math.abs(end.x - f.impactX) < 1e-6 && Math.abs(end.y) < 1e-6);
      assert.ok(missileAt(launch, f.duration / 2).y > 0);
    }
  }
  assert.ok(min > 2000 && min < 2500, `quickest ${min}`);
  assert.ok(max > 14000 && max < 16000, `longest ${max}`);
  // A higher angle flies longer to the same spot.
  assert.ok(flight(70, 0.5).duration > flight(30, 0.5).duration);
});

test('playable: even the quickest shot over the wall leaves time to reach the shelter, from the furthest start', () => {
  let quickest = Infinity;
  for (let angle = WORLD.minAngle; angle <= WORLD.maxAngle; angle += 0.5) {
    for (let power = 0; power <= 1; power += 0.01) {
      const f = flight(angle, power);
      if (f.wall === null) quickest = Math.min(quickest, SIREN_MS + f.duration);
    }
  }
  const run = WORLD.startFar / WORLD.speed * 1000;
  const network = 400; // the launch to the defender's phone, and the run back
  assert.ok(quickest - run - network >= 1000, `${quickest - run - network} ms to react`);
});

test('defender: runs at its speed, a new run redirects, stops at the target', () => {
  assert.equal(defenderAt(50, [], 10000), 50);
  assert.equal(defenderAt(50, [{ at: 0, x: 90 }], 1000), 50 + WORLD.speed);
  assert.equal(defenderAt(50, [{ at: 0, x: 90 }], 60000), 90);
  assert.equal(defenderAt(50, [{ at: 0, x: 90 }, { at: 2000, x: 0 }], 3000), 50 + WORLD.speed);
});

test('waiting until the second member joins', () => {
  const s = gameState([joined(A, 1000)], 5000);
  assert.equal(s.phase, 'waiting');
  assert.deepEqual(s.members, [A]);
});

test('round 1: the first joiner aims; a hit scores for them', () => {
  let s = gameState(start, 3000);
  assert.deepEqual([s.phase, s.round, s.attacker, s.defender], ['aiming', 1, A, B]);
  const x = s.layout.start;
  const events = [...start, launched(A, 1, 60, x / 100, 3000)];
  s = gameState(events, 3500);
  assert.equal(s.phase, 'flying');
  const impact = s.launch.impact;
  assert.equal(impact, 3000 + SIREN_MS + flight(60, x / 100).duration);
  s = gameState(events, impact + 10);
  assert.equal(s.phase, 'result');
  const { round, attacker, hit, sheltered, impactX, defenderX, layout: l, launch } = s.results[0];
  assert.deepEqual({ round, attacker, hit, sheltered, impactX, defenderX }, { round: 1, attacker: A, hit: true, sheltered: false, impactX: x, defenderX: x });
  assert.deepEqual([l, launch.impact], [layout(G, 1), impact]);
  assert.deepEqual(s.score, { [A]: 1 });
  s = gameState(events, impact + ROUND_GAP_MS);
  assert.deepEqual([s.phase, s.round, s.attacker, s.defender], ['aiming', 2, B, A]);
});

test('running into a shelter in time is safe, a tie; too late is a hit', () => {
  const { start: x, shelters } = gameState(start, 2000).layout;
  const shelter = shelters.reduce((a, b) => Math.abs(b - x) < Math.abs(a - x) ? b : a);
  const need = Math.abs(shelter - x) / WORLD.speed * 1000;
  const lob = launched(A, 1, 75, x / 100, 3000); // aimed at where B stands, a long flight
  const impact = gameState([...start, lob], 3000).launch.impact;
  assert.ok(need < impact - 3000);
  let s = gameState([...start, lob, ran(B, 1, shelter, 3100)], impact + 1);
  assert.deepEqual([s.results[0].sheltered, s.results[0].hit, s.score], [true, false, {}]);
  assert.equal(gameState([...start, lob, ran(B, 1, shelter, 3100)], impact + ROUND_GAP_MS).round, 2, 'on to the next round');
  s = gameState([...start, lob, ran(B, 1, shelter, impact - need / 4)], impact + 1);
  assert.deepEqual([s.results[0].sheltered, s.results[0].hit], [false, true]);
});

test('out of a shelter is a hit, wherever it lands', () => {
  const { start: x } = gameState(start, 2000).layout;
  const impactX = x > 50 ? 0 : 100;
  const s = gameState([...start, launched(A, 1, 60, impactX / 100, 3000)], 60000);
  assert.deepEqual([s.results[0].hit, s.results[0].sheltered, s.score], [true, false, { [A]: 1 }]);
});

test('ignored: running before the siren, after impact, or as the attacker; launching as the defender or twice', () => {
  const { start: x, shelters } = gameState(start, 2000).layout;
  const lob = launched(A, 1, 75, x / 100, 3000);
  const impact = gameState([...start, lob], 3000).launch.impact;
  // Into a shelter before the launch: doesn't count.
  let s = gameState([...start, ran(B, 1, shelters[0], 2500), lob], impact + 1);
  assert.equal(s.results[0].hit, true);
  s = gameState([...start, lob, ran(B, 1, shelters[0], impact + 1)], impact + 2);
  assert.equal(s.results[0].defenderX, x);
  s = gameState([...start, lob, ran(A, 1, shelters[0], 3100)], impact + 1);
  assert.equal(s.results[0].defenderX, x);
  s = gameState([...start, launched(B, 1, 45, 0.5, 3000)], 60000);
  assert.deepEqual([s.phase, s.launch], ['aiming', null]);
  s = gameState([...start, lob, launched(A, 1, 30, 0, 3100)], 3200);
  assert.equal(s.launch.power, x / 100);
  s = gameState([...start, launched(A, 2, 45, 0.5, 3000)], 3200);
  assert.equal(s.launch, null, 'a launch for another round');
});

test(`first to ${WIN} wins; roles swap every round`, () => {
  // Every launch lands on the defender, who never moves: the attacker always scores.
  const events = [...start];
  let t = 3000;
  for (let round = 1; round <= 2 * WIN; round++) {
    const s = gameState(events, t);
    if (s.phase === 'over') break;
    assert.equal(s.phase, 'aiming');
    assert.equal(s.attacker, round % 2 ? A : B);
    events.push(launched(s.attacker, round, 60, s.layout.start / 100, t));
    t = gameState(events, t).launch.impact + ROUND_GAP_MS;
  }
  const s = gameState(events, t);
  assert.equal(s.phase, 'over');
  assert.equal(s.winner, A, 'A attacks rounds 1, 3, 5: 3–2');
  assert.deepEqual(s.score, { [A]: 3, [B]: 2 });
  assert.equal(s.results.length, 5);
});

test('a leave or 10 idle minutes ends the game', () => {
  assert.equal(gameState([...start, ev('game-left', { email: B, at: 3000 })], 3001).phase, 'ended');
  assert.equal(gameState(start, 2000 + IDLE_MS + 1).phase, 'ended');
  assert.equal(gameState(start, 2000 + IDLE_MS - 1).phase, 'aiming');
});

// A game and a shot that brings down a high lob: the defender runs to the turret at once and fires, once there, where
// the missile will be when the shot gets there, with time for another shot before it.
function interception() {
  for (let i = 0; ; i++) {
    const g = `turret${i}`;
    const e = (key, value) => ({ key, value: { game: g, ...value } });
    const events = [e('game-joined', { space: `${A},${B}`, email: A, at: 1000 }), e('game-joined', { space: `${A},${B}`, email: B, at: 2000 }),
      e('game-launched', { round: 1, email: A, angle: 75, power: 1, at: 3000 }), e('game-ran', { round: 1, email: B, x: 0, at: 3100 })];
    let s = gameState(events, 3100);
    const { turret, start: x } = s.layout;
    events[3].value.x = turret;
    const there = 3100 + Math.abs(turret - x) / WORLD.speed * 1000;
    for (let t = s.launch.liftoff; t < s.launch.impact - 500; t += 100) {
      const m = missileAt(s.launch, t);
      const d = Math.hypot(m.x - turret, m.y - WORLD.turretHeight);
      const at = Math.round(t - d / WORLD.shotSpeed * 1000);
      if (at < there + RELOAD_MS || d > WORLD.shotRange) continue; // room for a shot before it
      const angle = Math.atan2(m.y - WORLD.turretHeight, m.x - turret) * 180 / Math.PI;
      return { e, events, s, turret, at, angle, t };
    }
  }
}

test('the turret: a shot that reaches the missile brings it down, and the round ends there', () => {
  const { e, events, s, turret, at, angle, t } = interception();
  const all = [...events, e('game-fired', { round: 1, email: B, angle, at })];
  const f = gameState(all, at);
  assert.ok(f.launch.end < s.launch.impact && Math.abs(f.launch.end - t) < 200, `brought down at ${f.launch.end}, aimed at ${t}`);
  const p = shotAt(turret, f.shots[0], f.launch.end), m = missileAt(f.launch, f.launch.end);
  assert.ok(Math.hypot(p.x - m.x, p.y - m.y) <= WORLD.shotRadius);
  const r = gameState(all, f.launch.end + 1);
  assert.equal(r.phase, 'result');
  assert.deepEqual([r.results[0].intercepted, r.results[0].hit, r.results[0].sheltered, r.score], [true, false, false, { [B]: 1 }]);
  assert.equal(gameState(all, f.launch.end + ROUND_GAP_MS).round, 2);
});

test('the turret: ignored away from it, as the attacker, before reloading; a miss is still a hit', () => {
  const { e, events, at, angle } = interception();
  const shotBy = (email, a, t, evs = events) => gameState([...evs, e('game-fired', { round: 1, email, angle: a, at: t })], 60000);
  // A miss: straight down the street.
  let s = shotBy(B, 0, at);
  assert.deepEqual([s.results[0].shots.length, s.results[0].hit, s.score], [1, true, { [A]: 1 }]);
  // As the attacker.
  s = shotBy(A, angle, at);
  assert.deepEqual([s.results[0].shots.length, s.results[0].hit], [0, true]);
  // Not at the turret: the run there taken away.
  s = shotBy(B, angle, at, events.slice(0, 3));
  assert.deepEqual([s.results[0].shots.length, s.results[0].hit], [0, true]);
  // A miss, then the good shot too soon after it.
  s = gameState([...events, e('game-fired', { round: 1, email: B, angle: 0, at: at - RELOAD_MS / 2 }),
    e('game-fired', { round: 1, email: B, angle, at })], 60000);
  assert.deepEqual([s.results[0].shots.length, s.results[0].hit], [1, true]);
});

test('the wall: a flat shot blows up on it, at the wall, and the defender scores; a lob clears it', () => {
  assert.notEqual(flight(30, 1).wall, null);
  assert.equal(flight(60, 0).wall, null);
  const flat = launched(A, 1, 30, 0.5, 3000);
  const { launch } = gameState([...start, flat], 3000);
  assert.equal(launch.end, launch.liftoff + launch.wall);
  const p = missileAt(launch, launch.end);
  assert.ok(Math.abs(p.x - WORLD.wallX) < 1e-9 && p.y < WORLD.wallHeight && p.y > 0);
  const s = gameState([...start, flat], launch.end + 1);
  assert.equal(s.phase, 'result');
  const { walled, intercepted, hit } = s.results[0];
  assert.deepEqual([walled, intercepted, hit, s.score], [true, false, false, { [B]: 1 }]);
  assert.equal(gameState([...start, flat], launch.end + ROUND_GAP_MS).round, 2);
});

test('inShelter', () => {
  assert.ok(inShelter([50], 50 + WORLD.shelterWidth / 2));
  assert.ok(!inShelter([50], 50 + WORLD.shelterWidth / 2 + 0.01));
});
