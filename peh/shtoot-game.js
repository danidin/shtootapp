// The missile game (see GAME.md): a bar above the messages of a 1:1 space (🚀 Play, Join, Waiting…) and the game
// screen. Moves go to the site's irun over a WebSocket; irun streams the game's events back, and the state is worked
// out from them by peh/game-rules.js, the same on both phones.
import { IRUN_URL } from './config.js';
import { WORLD, RELOAD_MS, gameState, missileAt, defenderAt, flight, inShelter, atTurret, shotAt } from './game-rules.js';

const LEFT = -23, RIGHT = 102; // the part of the world shown: the launcher and the street
const SIZE = 1.6; // figures and shelters are drawn this much larger than the world's units, to be seen on a phone
const AIM_SHOWN = 0.4; // how much of the arc the attacker sees while aiming
const FLASH_MS = 1200;
const MIN_SWIPE = 20; // px: shorter is a tap, not a launch
// Who runs, a new one every round (picked by the round's layout, so the same on both phones), and what they shout.
const CHARACTERS = ['🐔', '🦆', '🐧', '🤡', '🧙', '👵', '🦖', '🐸', '🤖', '🧟', '🐷', '🦄', '🥷', '🐈', '🦩', '🧛'];
const SHOUTS = ['AAAH!', 'Mama!', 'Not again!', 'Oy vey!', 'Run!!', 'Why me?!', 'Help!', 'Yalla yalla!', 'My hair!',
  'Eek!', 'Not today!', 'Wait for me!'];

const nameOf = (email) => (email || '').split('@')[0];

class ShtootGame extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.userID = JSON.parse(atob(localStorage.getItem('jwt').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email;
    this.games = new Map(); // game ID -> { events, seen: Set of event texts }
    this.offset = 0; // the server's clock minus ours
    this.pending = []; // runs sent but not back yet, drawn at once
    this.pendingShots = []; // the same for shots
    this.dismissed = new Set(); // finished games closed on this device
    this.lastResult = new Map(); // space -> "You won 3–1", this session
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .bar { display: flex; align-items: center; justify-content: flex-end; gap: 8px; font-size: 0.9em; min-height: 0; }
        .bar:empty { display: none; }
        .bar .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bar button { padding: 3px 10px; margin: 0 0 6px; border-radius: 14px; border: 1px solid light-dark(#0066cc, #6ab0ff);
          background: none; color: light-dark(#0066cc, #6ab0ff); cursor: pointer; font-size: 0.95em; }
        .bar button.primary { background: light-dark(#0066cc, #6ab0ff); color: light-dark(white, #121212); }
        .bar button:disabled { opacity: 0.5; }
        .screen { position: fixed; inset: 0; z-index: 20; background: #0b1020; touch-action: none; user-select: none; -webkit-user-select: none; }
        .screen[hidden] { display: none; }
        canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
        .top { position: absolute; top: 0; left: 0; right: 0; padding: 10px 14px; color: white; font-family: sans-serif;
          display: flex; flex-direction: column; gap: 4px; pointer-events: none; text-shadow: 0 1px 3px rgba(0,0,0,0.6); }
        .score { font-size: 18px; font-weight: bold; }
        .status { font-size: 16px; }
        .status.big { position: fixed; left: 0; right: 0; top: 38%; text-align: center; font-size: 28px; font-weight: bold; padding: 0 16px; }
        .leave { position: absolute; top: 8px; right: 10px; pointer-events: auto; background: rgba(255,255,255,0.15); color: white;
          border: none; border-radius: 16px; padding: 6px 12px; font-size: 14px; cursor: pointer; }
        .done { position: absolute; left: 50%; bottom: 12%; transform: translateX(-50%); padding: 10px 28px; font-size: 18px;
          border: none; border-radius: 22px; background: white; color: #0b1020; cursor: pointer; }
        .done[hidden] { display: none; }
      </style>
      <div class="bar"></div>
      <div class="screen" hidden>
        <canvas></canvas>
        <div class="top"><div class="score"></div><div class="status"></div></div>
        <button class="leave">Leave</button>
        <button class="done" hidden>Close</button>
      </div>`;
  }

  connectedCallback() {
    this.barEl = this.shadowRoot.querySelector('.bar');
    this.screenEl = this.shadowRoot.querySelector('.screen');
    this.canvas = this.shadowRoot.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.scoreEl = this.shadowRoot.querySelector('.score');
    this.statusEl = this.shadowRoot.querySelector('.status');
    this.doneBtn = this.shadowRoot.querySelector('.done');
    this.shadowRoot.querySelector('.leave').onclick = () => this._leave();
    this.doneBtn.onclick = () => this._close();
    this.barEl.addEventListener('click', (e) => {
      const action = e.target.closest('button')?.dataset.action;
      if (action) this._barAction(action);
    });
    this._setUpInput();
    window.addEventListener('shtoot-space', () => this._update());
    window.addEventListener('popstate', () => this._update());
    window.addEventListener('resize', () => this._resize());
    this._connect();
    this._update();
  }

  // ---- irun ----

  _connect() {
    this.connected = false;
    let ws;
    try {
      ws = new WebSocket(`${IRUN_URL.replace(/^http/, 'ws')}/ws`);
    } catch (_) {
      return this._reconnect();
    }
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: localStorage.getItem('jwt') }));
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (_) { return; }
      if (msg.type === 'hello') {
        this.offset = msg.now - Date.now();
        this.connected = true;
        this._tries = 0;
        this._update();
      } else if (msg.type === 'event') {
        this._addEvent(msg.key, msg.value);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this._update();
      this._reconnect();
    };
  }

  _reconnect() {
    this._tries = (this._tries || 0) + 1;
    clearTimeout(this._retry);
    this._retry = setTimeout(() => this._connect(), Math.min(30000, 1000 * 2 ** this._tries));
  }

  _send(msg) {
    if (!this.connected) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  // irun sends a game's events again after a reconnect: each is kept once.
  _addEvent(key, value) {
    if (!value?.game) return;
    let g = this.games.get(value.game);
    if (!g) this.games.set(value.game, g = { events: [], seen: new Set() });
    const text = key + JSON.stringify(value);
    if (g.seen.has(text)) return;
    g.seen.add(text);
    g.events.push({ key, value });
    if (key === 'game-ran' && value.email === this.userID) {
      this.pending = this.pending.filter(p => !(p.game === value.game && p.x === value.x));
    }
    if (key === 'game-fired' && value.email === this.userID) {
      this.pendingShots = this.pendingShots.filter(p => !(p.game === value.game && p.angle === value.angle));
    }
    if (key === 'game-launched') this.launching = false;
    if (key === 'game-joined' && g.events.length === 1) this._invited(value);
    this._update();
  }

  // The other member started a game: a notification, as on Android (which gets it from meitar), unless this space is
  // on screen, where the bar asks. Not for a game over a minute old, which irun may still send after a reload.
  async _invited({ game, space, email, at }) {
    if (email === this.userID || at < this.now() - 60000) return;
    if (document.visibilityState === 'visible' && this._space()?.space === space) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body: 'wants to play 🚀', tag: `game-${game}` };
    const registration = await navigator.serviceWorker?.getRegistration().catch(() => null);
    if (registration) registration.showNotification(email, options);
    else try { new Notification(email, options); } catch (_) {}
  }

  now() {
    return Date.now() + this.offset;
  }

  // ---- which game, and the bar ----

  _space() {
    const space = new URLSearchParams(location.search).get('space') || '';
    const members = [...new Set(space.split(',').map(m => m.trim()).filter(Boolean))].sort();
    return members.length === 2 && members.includes(this.userID) ? { space: members.join(','), members } : null;
  }

  // The newest game in this space that hasn't ended (or has just finished and isn't closed yet), with its state.
  _current() {
    const here = this._space();
    if (!here) return null;
    let best = null;
    for (const [id, g] of this.games) {
      const first = g.events[0]?.value;
      if (first?.space !== here.space) continue;
      const state = gameState(g.events, this.now());
      if (state.phase === 'ended' || (state.phase === 'over' && this.dismissed.has(id))) continue;
      if (!best || first.at > best.at) best = { id, at: first.at, state };
    }
    return best;
  }

  _update() {
    const here = this._space();
    const current = this._current();
    const other = here?.members.find(m => m !== this.userID);
    let bar = '';
    if (!here) {
      bar = '';
    } else if (!current) {
      const last = this.lastResult.get(here.space);
      bar = `<span class="text">${last ? this._esc(last) : ''}</span>
        <button data-action="play" ${this.connected ? '' : 'disabled'}>🚀 ${last ? 'Play again' : 'Play'}</button>`;
    } else if (current.state.phase === 'waiting') {
      bar = current.state.members.includes(this.userID)
        ? `<span class="text">Waiting for ${this._esc(nameOf(other))}…</span><button data-action="cancel">Cancel</button>`
        : `<span class="text">${this._esc(nameOf(other))} wants to play 🚀</span><button class="primary" data-action="join">Join</button>`;
    }
    if (this.barEl.innerHTML !== bar) this.barEl.innerHTML = bar;
    const playing = current && current.state.phase !== 'waiting';
    if (playing && this.screenEl.hidden) this._open(current.id);
    else if (playing) this.gameId = current.id; // a newer game than the one on screen
    if (!playing && !this.screenEl.hidden) this._hide();
  }

  _esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  _barAction(action) {
    this._audio(); // a tap: the music may play later
    const current = this._current();
    if (action === 'play') this._send({ type: 'join', space: this._space()?.space });
    if (action === 'join' && current) this._send({ type: 'join', game: current.id });
    if (action === 'cancel' && current) this._send({ type: 'leave', game: current.id });
  }

  // ---- the game screen ----

  _open(id) {
    this.gameId = id;
    this.screenEl.hidden = false;
    this._resize();
    const frame = () => {
      if (this.screenEl.hidden) return;
      this._draw();
      this._raf = requestAnimationFrame(frame);
    };
    this._raf = requestAnimationFrame(frame);
  }

  _hide() {
    this.screenEl.hidden = true;
    cancelAnimationFrame(this._raf);
    this._music(false);
    this.gameId = null;
    this.aim = null;
  }

  _leave() {
    if (this.gameId) this._send({ type: 'leave', game: this.gameId });
    this._hide();
  }

  // A finished game: the result stays in the bar, and irun can forget the game.
  _close() {
    const g = this.games.get(this.gameId);
    if (g) {
      const s = gameState(g.events, this.now());
      const other = s.members.find(m => m !== this.userID);
      const mine = s.score[this.userID] || 0, theirs = s.score[other] || 0;
      this.lastResult.set(s.space, s.winner === this.userID ? `You won ${mine}–${theirs} 🎉` : `${nameOf(other)} won ${theirs}–${mine}`);
      this.dismissed.add(this.gameId);
      this._send({ type: 'leave', game: this.gameId });
    }
    this._hide();
    this._update();
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = this.screenEl;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w;
    this.h = h;
    // One scale for both directions: the street and the highest lob (about 115 up) fit.
    this.scale = Math.min(w / (RIGHT - LEFT), (h * 0.7) / 120);
    this.x0 = (w - (RIGHT - LEFT) * this.scale) / 2;
    this.ground = h * 0.82;
  }

  sx(x) { return this.x0 + (x - LEFT) * this.scale; }
  sy(y) { return this.ground - y * this.scale; }
  wx(px) { return (px - this.x0) / this.scale + LEFT; }
  wy(py) { return (this.ground - py) / this.scale; }

  _state() {
    const g = this.games.get(this.gameId);
    return g ? gameState(g.events, this.now()) : null;
  }

  // The round's runs and shots, with our own that irun hasn't sent back yet.
  _runs(s) {
    return [...s.runs, ...this.pending.filter(p =>
      p.game === this.gameId && p.round === s.round && !s.runs.some(r => r.x === p.x))].sort((a, b) => a.at - b.at);
  }
  _shots(s) {
    return [...s.shots, ...this.pendingShots.filter(p =>
      p.game === this.gameId && p.round === s.round && !s.shots.some(r => r.angle === p.angle))].sort((a, b) => a.at - b.at);
  }

  // The attacker swipes (from anywhere) up and to the right: direction is the angle, length where it lands. The
  // defender taps where to run, or, standing at the turret, the sky above the figure to shoot there.
  _setUpInput() {
    const screen = this.shadowRoot.querySelector('.screen');
    screen.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      this._audio();
      const s = this._state();
      if (!s) return;
      if (s.phase === 'aiming' && s.attacker === this.userID && !this.launching) {
        this.aim = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY };
        screen.setPointerCapture(e.pointerId);
      } else if (s.phase === 'flying' && s.defender === this.userID && this.now() < s.launch.end) {
        const now = this.now();
        const manned = atTurret(s.layout.turret, defenderAt(s.layout.start, this._runs(s), now));
        if (manned && e.clientY < this.ground - this.scale * SIZE * 6) {
          if (now - (this._shots(s).at(-1)?.at ?? -Infinity) < RELOAD_MS) return;
          const a = Math.atan2(this.wy(e.clientY) - WORLD.turretHeight, this.wx(e.clientX) - s.layout.turret);
          const angle = Math.round(Math.min(180, Math.max(0, a * 180 / Math.PI)) * 10) / 10;
          if (this._send({ type: 'fire', game: this.gameId, round: s.round, angle })) {
            this.pendingShots.push({ game: this.gameId, round: s.round, at: now, angle });
          }
          return;
        }
        const x = Math.round(Math.min(WORLD.width, Math.max(0, this.wx(e.clientX))) * 100) / 100;
        if (this._send({ type: 'run', game: this.gameId, round: s.round, x })) {
          this.pending.push({ game: this.gameId, round: s.round, at: this.now(), x });
        }
      }
    });
    screen.addEventListener('pointermove', (e) => {
      if (!this.aim) return;
      this.aim.x = e.clientX;
      this.aim.y = e.clientY;
    });
    const release = () => {
      if (!this.aim) return;
      const shot = this._shot();
      this.aim = null;
      const s = this._state();
      if (!shot || s?.phase !== 'aiming' || s.attacker !== this.userID) return;
      if (this._send({ type: 'launch', game: this.gameId, round: s.round, angle: shot.angle, power: shot.power })) {
        this.launching = true;
        setTimeout(() => { this.launching = false; }, 4000); // in case it never comes back
      }
    };
    screen.addEventListener('pointerup', release);
    screen.addEventListener('pointercancel', () => { this.aim = null; });
  }

  // The swipe so far as a launch, or null if it's too short to count. Past that, its length is where it lands: from
  // the start of the street to the end over 60% of the screen's shorter side.
  _shot() {
    const dx = this.aim.x - this.aim.x0, dy = this.aim.y0 - this.aim.y;
    const len = Math.hypot(dx, dy);
    if (len < MIN_SWIPE) return null;
    const angle = Math.min(WORLD.maxAngle, Math.max(WORLD.minAngle, Math.atan2(dy, Math.max(dx, 0.001)) * 180 / Math.PI));
    const power = Math.min(1, (len - MIN_SWIPE) / (Math.min(this.w, this.h) * 0.6));
    return { angle: Math.round(angle * 10) / 10, power: Math.round(power * 1000) / 1000 };
  }

  // ---- drawing ----

  _draw() {
    const s = this._state();
    if (!s) return;
    const now = this.now();
    const { ctx, w, h } = this;
    const me = this.userID, other = s.members.find(m => m !== me);
    const last = s.results.at(-1);
    const showingResult = s.phase === 'result' || s.phase === 'over';

    // Sky, ground.
    const sky = ctx.createLinearGradient(0, 0, 0, this.ground);
    sky.addColorStop(0, '#0b1020');
    sky.addColorStop(1, '#27406b');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#3b3222';
    ctx.fillRect(0, this.ground, w, h - this.ground);
    ctx.fillStyle = '#5a4a30';
    ctx.fillRect(this.sx(0), this.ground, WORLD.width * this.scale, 3);

    // The round being drawn: between rounds and at the end, the one that just ended (kept in its result). Our own
    // runs are drawn at once, before irun sends them back.
    const round = showingResult && last ? last : s;
    const { layout, launch } = round;
    const runs = showingResult ? round.runs : this._runs(s);
    const shots = showingResult ? round.shots : this._shots(s);

    // The defender: behind the shelters, so inside one they're hidden.
    if (layout) {
      const dx = showingResult && last ? last.defenderX : defenderAt(layout.start, runs, now);
      const target = runs.at(-1)?.x;
      if (!showingResult && target !== undefined && s.defender === me && Math.abs(target - dx) > 0.2) {
        ctx.strokeStyle = 'rgba(255,255,255,0.6)';
        ctx.lineWidth = 2;
        const tx = this.sx(target), ty = this.ground - 4;
        ctx.beginPath(); ctx.moveTo(tx - 5, ty - 5); ctx.lineTo(tx + 5, ty + 5); ctx.moveTo(tx + 5, ty - 5); ctx.lineTo(tx - 5, ty + 5); ctx.stroke();
      }
      // Inside a shelter they can't be seen (they peek out once it's over); hit, they fly.
      const inside = inShelter(layout.shelters, dx);
      const color = (showingResult ? this._defenderOf(s, last) : s.defender) === me ? '#4fc3f7' : '#ffb74d';
      const who = CHARACTERS[Math.floor(layout.look * CHARACTERS.length)];
      if (showingResult && last?.hit) {
        this._tumble(who, dx, launch, now);
      } else if (!inside) {
        const before = defenderAt(layout.start, runs, now - 60);
        const moving = !showingResult && Math.abs(dx - before) > 0.01;
        if (moving) this.facing = Math.sign(dx - before);
        this._figure(who, dx, color, moving, now);
        if (s.phase === 'flying' && launch) this._bubble(SHOUTS[Math.floor(layout.look * 7919) % SHOUTS.length], dx, now);
      }
      // Peeking from behind the dome, so drawn before it.
      const home = layout.shelters.find(c => inShelter([c], dx));
      if (inside && home !== undefined && showingResult && now >= launch.end) this._peek(who, home, now - launch.end);
      for (const c of layout.shelters) this._shelter(c, inside && inShelter([c], dx) ? color : null);
      // The turret, in front of whoever mans it, pointing where it last shot.
      this._turret(layout.turret, shots.at(-1)?.angle ?? 90, atTurret(layout.turret, dx) ? color : null);
    }

    // The launcher, pointing where it's aimed (or was), and the wall in front of it.
    const aimShot = this.aim && this._shot();
    const angle = aimShot?.angle ?? launch?.angle ?? 45;
    this._launcher(angle);
    this._wall();

    // Aiming: the first part of the arc, red if it would hit the wall.
    if (aimShot) {
      const f = flight(aimShot.angle, aimShot.power);
      const shown = { liftoff: 0, impact: f.duration, ...f };
      ctx.fillStyle = f.wall === null ? 'rgba(255,255,255,0.7)' : 'rgba(255,80,80,0.9)';
      for (let t = 0; t < f.duration * AIM_SHOWN; t += 120) {
        const p = missileAt(shown, t);
        ctx.beginPath(); ctx.arc(this.sx(p.x), this.sy(p.y), 2, 0, Math.PI * 2); ctx.fill();
      }
    }

    // The missile and its trail, the shots, then the blast: on the ground, or in the air if a shot or the wall brought
    // it down.
    if (launch) {
      const p = missileAt(launch, Math.min(now, launch.end));
      if (p && now < launch.end) {
        ctx.strokeStyle = 'rgba(255,200,120,0.5)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let t = launch.liftoff; t <= now; t += Math.max(30, (now - launch.liftoff) / 40)) {
          const q = missileAt(launch, t);
          if (t === launch.liftoff) ctx.moveTo(this.sx(q.x), this.sy(q.y)); else ctx.lineTo(this.sx(q.x), this.sy(q.y));
        }
        ctx.lineTo(this.sx(p.x), this.sy(p.y));
        ctx.stroke();
        const s2 = (now - launch.liftoff) / 1000;
        const heading = Math.atan2(launch.v * Math.sin(launch.theta) - WORLD.g * s2, launch.v * Math.cos(launch.theta));
        this._missile(p, heading);
      }
      if (now < launch.end) {
        ctx.strokeStyle = '#fff59d';
        ctx.lineWidth = 3;
        for (const shot of shots) {
          const q = shotAt(layout.turret, shot, now), tail = shotAt(layout.turret, shot, Math.max(shot.at, now - 60));
          if (!q || !tail) continue;
          ctx.beginPath(); ctx.moveTo(this.sx(tail.x), this.sy(tail.y)); ctx.lineTo(this.sx(q.x), this.sy(q.y)); ctx.stroke();
        }
      }
      const since = now - launch.end;
      if (since >= 0 && since < FLASH_MS) {
        const r = WORLD.blast * this.scale * Math.min(1, since / 250);
        ctx.fillStyle = `rgba(255,${120 + Math.round(80 * (1 - since / FLASH_MS))},40,${0.8 * (1 - since / FLASH_MS)})`;
        ctx.beginPath();
        if (launch.end < launch.impact) {
          const q = missileAt(launch, launch.end);
          ctx.arc(this.sx(q.x), this.sy(q.y), r * 0.6, 0, Math.PI * 2);
        } else {
          ctx.arc(this.sx(launch.impactX), this.ground, r, Math.PI, 0);
        }
        ctx.fill();
      }
      if (since >= 0 && since < FLASH_MS && !this._boomed?.has(launch.end)) {
        (this._boomed ||= new Set()).add(launch.end);
        const hitMe = last?.launch === launch && last.hit && last.attacker !== me;
        navigator.vibrate?.(hitMe ? 400 : 80);
      }
    }

    // The music, for the defender and the attacker alike, from the launch to the end of the round.
    this._music(!!(s.phase === 'flying' && s.launch && now < s.launch.end), s.launch ? s.launch.end - now : Infinity);

    // Words.
    const mine = s.score[me] || 0, theirs = s.score[other] || 0;
    this.scoreEl.textContent = `You ${mine} – ${theirs} ${nameOf(other)}`;
    this.statusEl.textContent = this._status(s, last, other, now);
    this.statusEl.classList.toggle('big', showingResult);
    this.doneBtn.hidden = s.phase !== 'over';
  }

  _defenderOf(s, result) {
    return s.members.find(m => m !== result?.attacker);
  }

  _status(s, last, other, now) {
    const me = this.userID, them = nameOf(other);
    if (s.phase === 'over') return s.winner === me ? 'You won! 🎉' : `${them} won.`;
    if (s.phase === 'result' && last) {
      const iAttacked = last.attacker === me;
      if (last.walled) return iAttacked ? `Blown up on the wall 🧱 — ${them}'s point.` : 'It hit the wall! 🧱 Your point.';
      if (last.intercepted) return iAttacked ? `${them} shot it down.` : 'Shot it down! 🎯 Your point.';
      if (last.hit) return iAttacked ? 'Caught in the open! 💥 Your point.' : `Caught in the open 💥 — ${them}'s point.`;
      return iAttacked ? `${them} made it to the shelter — a tie.` : 'Safe in the shelter — a tie.';
    }
    if (s.phase === 'aiming') {
      if (s.attacker === me) return this.launching ? 'Launching…' : 'Your turn: swipe up and right to launch, over the wall';
      return `${them} is aiming…`;
    }
    if (s.phase === 'flying') {
      const left = Math.max(0, Math.ceil((s.launch.impact - now) / 1000));
      if (s.defender !== me) return `${them} is running… (${left})`;
      return atTurret(s.layout.turret, defenderAt(s.layout.start, this._runs(s), now))
        ? `🎯 Tap the sky to shoot it down (${left})`
        : `🚨 Incoming! Run to the shelter, or the turret to shoot (${left})`;
    }
    return '';
  }

  // The character on the street, over a shadow in the defender's colour (blue is you): hopping and wobbling while it
  // runs, facing the way it goes (emoji face left as drawn).
  _figure(who, x, color, moving, now) {
    const { ctx } = this;
    const k = this.scale * SIZE, px = this.sx(x), base = this.ground;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.ellipse(px, base, k * 2, k * 0.6, 0, 0, Math.PI * 2); ctx.fill();
    ctx.save();
    ctx.translate(px, base - (moving ? Math.abs(Math.sin(now / 80)) * k * 1.5 : 0));
    if (moving) ctx.rotate(Math.sin(now / 80) * 0.2);
    if (this.facing > 0) ctx.scale(-1, 1);
    this._emoji(who, 0, 0, k * 5.5);
    ctx.restore();
  }

  _emoji(text, x, y, size) {
    const { ctx } = this;
    ctx.font = `${Math.round(size)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'white';
    ctx.fillText(text, x, y - size * 0.12);
  }

  // What they shout while it's in the air, shaking.
  _bubble(text, x, now) {
    const { ctx } = this;
    const k = this.scale * SIZE, size = Math.max(12, k * 2.2);
    ctx.font = `bold ${Math.round(size)}px sans-serif`;
    const w = ctx.measureText(text).width + size;
    const px = Math.min(this.w - w / 2 - 4, Math.max(w / 2 + 4, this.sx(x) + Math.sin(now / 35) * 1.5));
    const py = this.ground - k * 7.5;
    ctx.fillStyle = 'white';
    ctx.beginPath(); ctx.roundRect(px - w / 2, py - size * 1.5, w, size * 1.5, size * 0.6); ctx.fill();
    ctx.beginPath(); ctx.moveTo(this.sx(x) - 4, py - 1); ctx.lineTo(this.sx(x) + 4, py - 1); ctx.lineTo(this.sx(x), py + 7); ctx.fill();
    ctx.fillStyle = '#c62828';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px, py - size * 0.75);
  }

  // Hit: thrown up and away from the impact, spinning, then flat on the ground, seeing stars.
  _tumble(who, x, launch, now) {
    const t = (now - launch.impact) / 1000;
    if (t < 0) return;
    const k = this.scale * SIZE, dir = Math.sign(x - launch.impactX) || 1;
    const up = 30, fall = 20, landed = up / fall; // units/s, units/s², when it's back down
    const tt = Math.min(t, landed);
    const fx = Math.min(RIGHT - 3, Math.max(LEFT + 3, x + dir * 12 * tt)), fy = up * tt - fall * tt * tt;
    const { ctx } = this;
    const size = k * 5.5;
    ctx.save();
    // Turned about its middle, which is half its height above the ground when it's down.
    ctx.translate(this.sx(fx), this.sy(Math.max(0, fy)) - size * 0.45);
    ctx.rotate(t < landed ? dir * t * 12 : dir * Math.PI / 2);
    this._emoji(who, 0, size * 0.45, size);
    ctx.restore();
    if (t >= landed) this._emoji('💫', this.sx(fx) + Math.sin(now / 150) * k, this.ground - k * 4, k * 3);
  }

  // Safe: peeking out over the top of the shelter once it's over.
  _peek(who, c, since) {
    const k = this.scale * SIZE, half = WORLD.shelterWidth / 2 * this.scale;
    const rise = Math.min(1, since / 400);
    this._emoji(who, this.sx(c), this.ground - half * 1.2 * SIZE - k * 1.2 * rise + k * 1.5, k * 3.5 * (0.5 + rise / 2));
  }

  // A shelter: as wide as it counts for, drawn taller; outlined in the defender's colour when they're inside.
  _shelter(c, occupant) {
    const { ctx } = this;
    const half = WORLD.shelterWidth / 2 * this.scale, px = this.sx(c), base = this.ground;
    const height = half * 1.2 * SIZE;
    ctx.fillStyle = '#8d99ae';
    ctx.beginPath(); ctx.ellipse(px, base, half, height, 0, Math.PI, 0); ctx.fill();
    if (occupant) {
      ctx.strokeStyle = occupant;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.ellipse(px, base, half, height, 0, Math.PI, 0); ctx.stroke();
    }
    ctx.fillStyle = '#2b2d42';
    ctx.fillRect(px - half * 0.3, base - height * 0.55, half * 0.6, height * 0.55);
  }

  // The turret: a base as wide as it counts for, and a barrel from the height its shots start at. Outlined in the
  // defender's colour when they're at it.
  _turret(x, angle, occupant) {
    const { ctx } = this;
    const k = this.scale * SIZE, px = this.sx(x), pivot = this.sy(WORLD.turretHeight);
    const half = WORLD.turretWidth / 2 * this.scale;
    ctx.save();
    ctx.translate(px, pivot);
    ctx.rotate(-angle * Math.PI / 180);
    ctx.fillStyle = '#9aa58a';
    ctx.fillRect(0, -k * 0.35, k * 3, k * 0.7);
    ctx.restore();
    ctx.fillStyle = '#556b2f';
    ctx.beginPath();
    ctx.moveTo(px - half, this.ground); ctx.lineTo(px - half * 0.6, pivot); ctx.lineTo(px + half * 0.6, pivot); ctx.lineTo(px + half, this.ground);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath(); ctx.arc(px, pivot, half * 0.6, Math.PI, 0); ctx.fill();
    if (occupant) {
      ctx.strokeStyle = occupant;
      ctx.lineWidth = 3;
      ctx.stroke();
    }
  }

  // The wall: as tall as it counts for, in bricks.
  _wall() {
    const { ctx } = this;
    const w = 1.5 * this.scale, h = WORLD.wallHeight * this.scale, px = this.sx(WORLD.wallX), top = this.ground - h;
    ctx.fillStyle = '#8d4a35';
    ctx.fillRect(px - w / 2, top, w, h);
    ctx.strokeStyle = '#5d2f22';
    ctx.lineWidth = 1;
    const rows = 6;
    ctx.beginPath();
    for (let i = 1; i < rows; i++) {
      const y = top + h * i / rows;
      ctx.moveTo(px - w / 2, y); ctx.lineTo(px + w / 2, y);
    }
    for (let i = 0; i < rows; i++) {
      const y = top + h * i / rows, x = px + (i % 2 ? -w / 6 : w / 6);
      ctx.moveTo(x, y); ctx.lineTo(x, y + h / rows);
    }
    ctx.stroke();
  }

  _launcher(angle) {
    const { ctx } = this;
    const k = this.scale * SIZE, px = this.sx(WORLD.launcherX), base = this.ground;
    ctx.fillStyle = '#555';
    ctx.fillRect(px - k * 2, base - k * 1.2, k * 4, k * 1.2);
    ctx.save();
    ctx.translate(px, base - k * 1.2);
    ctx.rotate(-angle * Math.PI / 180);
    ctx.fillStyle = '#888';
    ctx.fillRect(0, -k * 0.5, k * 4, k);
    ctx.restore();
  }

  _missile(p, heading) {
    const { ctx } = this;
    const k = this.scale * SIZE;
    ctx.save();
    ctx.translate(this.sx(p.x), this.sy(p.y));
    ctx.rotate(-heading);
    ctx.fillStyle = '#e0e0e0';
    ctx.fillRect(-k * 1.6, -k * 0.35, k * 2.6, k * 0.7);
    ctx.fillStyle = '#e53935';
    ctx.beginPath(); ctx.moveTo(k * 1, -k * 0.35); ctx.lineTo(k * 1.8, 0); ctx.lineTo(k * 1, k * 0.35); ctx.fill();
    ctx.fillStyle = 'rgba(255,170,60,0.9)';
    ctx.beginPath(); ctx.moveTo(-k * 1.6, -k * 0.3); ctx.lineTo(-k * 2.6, 0); ctx.lineTo(-k * 1.6, k * 0.3); ctx.fill();
    ctx.restore();
  }

  // ---- sound ----

  // Browsers only start audio after a tap, so this is called from taps.
  _audio() {
    if (!this.audio) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.audio = new Ctx();
    }
    if (this.audio.state === 'suspended') this.audio.resume();
  }

  // Dramatic music made here (no sound files), in D minor at 140 bpm: a driving bass in eighths under brass chords, one a
  // bar (Dm, B♭, Gm, A), and timpani on the beat; in the last 4 s (left, ms) the drums double and strings join in.
  _music(on, left = Infinity) {
    this.musicLeft = left;
    if (on === !!this.music) return;
    if (!on) {
      const { master, timer } = this.music;
      clearInterval(timer);
      master.gain.setTargetAtTime(0, this.audio.currentTime, 0.15);
      setTimeout(() => master.disconnect(), 1500);
      this.music = null;
      return;
    }
    if (!this.audio) return;
    const a = this.audio;
    const master = a.createGain();
    master.gain.value = 0.6;
    master.connect(a.destination);
    const EIGHTH = 60 / 140 / 2;
    const ROOTS = [38, 34, 31, 33]; // D2, B♭1, G1, A1 (MIDI notes)
    const CHORDS = [[62, 65, 69], [58, 62, 65], [55, 58, 62], [57, 61, 64]];
    const BASS = [0, 0, 12, 0, 0, 12, 7, 12]; // above the bar's root
    const music = this.music = { master, step: 0, next: a.currentTime + 0.05 };
    // Schedules a little ahead, so the timer's jitter doesn't show.
    music.timer = setInterval(() => {
      while (music.next < a.currentTime + 0.2) {
        const t = music.next, beat = music.step % 8, bar = Math.floor(music.step / 8) % 4;
        const tense = this.musicLeft < 4000;
        this._note(master, 'sawtooth', ROOTS[bar] + BASS[beat], t, EIGHTH * 0.85, 0.22, 500);
        if (beat === 0) for (const n of CHORDS[bar]) this._note(master, 'sawtooth', n, t, EIGHTH * 7.5, 0.06, 1600, 0.06);
        if (beat % 4 === 0 || (tense && beat % 2 === 0)) this._drum(master, t);
        if (tense) this._note(master, 'square', CHORDS[bar][beat % 3] + 12, t, EIGHTH * 0.5, 0.03, 3000);
        music.step++;
        music.next += EIGHTH;
      }
    }, 50);
  }

  _note(dest, type, midi, t, duration, volume, cutoff, attack = 0.005) {
    const a = this.audio;
    const osc = a.createOscillator(), filter = a.createBiquadFilter(), gain = a.createGain();
    osc.type = type;
    osc.frequency.value = 440 * 2 ** ((midi - 69) / 12);
    filter.type = 'lowpass';
    filter.frequency.value = cutoff;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(volume, t + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(filter).connect(gain).connect(dest);
    osc.start(t);
    osc.stop(t + duration + 0.05);
  }

  // A timpani hit: a low tone falling in pitch.
  _drum(dest, t) {
    const a = this.audio;
    const osc = a.createOscillator(), gain = a.createGain();
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.3);
    gain.gain.setValueAtTime(0.7, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    osc.connect(gain).connect(dest);
    osc.start(t);
    osc.stop(t + 0.55);
  }
}

customElements.define('shtoot-game', ShtootGame);
