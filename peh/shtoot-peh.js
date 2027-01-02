import { initKeys, createNewKey, importKeyBundle, encryptForSpace, decryptMessage, getStoredKeys, signShtoot, signDeviceKey, ensureDeviceKey, retiringDeviceKeys, dropDeviceKeys, historyKey } from './crypto.js';
import { gql } from './gql.js';
import { GRAPHQL_URL, GRAPHQL_WS_URL, MEDIA_URL, KEYS_URL, SITES, SITE } from './config.js';
import { emojiFor, ready as emojiReady } from './emoji.js';
import { encryptFile, decryptFile } from './media-crypto.js';
import { encryptForDevices, keyIdOf } from './envelope.js';
import { openHistory, listed } from './history.js';
import { checkShtoot, fetchKey, knownKeys, rememberKey, verificationCode, fetchDeviceKeys, checkDeviceKeys, DEVICE_KEY_ROTATION, DEVICE_KEY_GRACE } from './identity.js';

// Shown at the end of a shtoot whose signature doesn't match the sender's key.
const SIG_WARNING = "Couldn't verify who sent this";
// Shown in place of an encrypted shtoot this device's key can't open: one sent to an
// older key, or before this device had one.
const UNREADABLE = "🔒 Can't be read with this device's key";
// Shown in place of a version 2 shtoot with no copy of its key for this device's key:
// sent before this device had one (see FORWARD.md).
const NOT_FOR_DEVICE = "🔒 Sent before this device was set up";
// Shown in place of an envelope from a newer app (an e2e version this one doesn't know).
const OUTDATED = "🔒 Update Shtoot to read this";

// Whether a site's ozen answers /health: it's up and reaches Partzoof (see CLUSTER.md).
const siteHealthy = (i) => fetch(`${SITES[i].ozen}/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
  .then(r => r.ok, () => false);
// How many checks in a row decide: leaving a failing site, and going back to the first one.
const SITE_FAILURES = 2;
const HOME_SUCCESSES = 4;
const SITE_CHECK_EVERY = 15_000;

// The parsed envelope of an encrypted shtoot's text, or null.
// The reaction row (see REACTIONS.md).
const REACTIONS = ['❤️', '😂', '👍', '😮', '😢', '🙏'];
// How long a touch is held to reply, and how long after it a click or contextmenu belongs to it.
const HOLD_MS = 500, AFTER_HOLD_MS = 800;
// A missile game's system shtoot (see GAME.md): irun's, with the game's ID and one of its two texts.
const isGameNote = (s) => typeof s.game === 'string' && (s.text === 'started a game 🚀' || /^won \d+–\d+ 🏆$/.test(s.text));

const envelopeOf = (text) => {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && 'e2e' in parsed ? parsed : null;
  } catch (_) {
    return null;
  }
};

class ShtootPeh extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    // Every shtoot the user can see, in Partzoof order: saved on the device and
    // continued from ozen (see SYNC.md). Never cleared: a reconnect carries on.
    this.shtoots = [];
    this._ids = new Set();
    this._listed = []; // the same shtoots as ozen sent them, as the device saves them
    // Each sender's first validly signed shtoot (see _findFirstSigned), and how far
    // the search got.
    this._firstSigned = new Map();
    this._scanFrom = new Map();
    this._senderScans = new Map();
    this._backfill = [];
    this.jwt = localStorage.getItem('jwt');
    this.userID = this.decodeJwtResponse(this.jwt).email;
    this.space = this._getSpaceFromRoute();
    // With no ?space, the space selector picks one after history loads.
    this.waitingForSpace = !new URLSearchParams(window.location.search).has('space');
    this.apiUrl = GRAPHQL_URL;
    this.wsUrl = GRAPHQL_WS_URL;
    this.ws = null;
    this.connected = false;
    this.subscribed = false;
    this.notificationRequested = false;
    this.connectedAt = Date.now();
    this.swRegistration = null;
    this.cryptoKeys = null;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; height: 100%; }
        .shtoots { flex: 1; overflow-y: auto; margin-bottom: 10px; padding: 6px; font-family: sans-serif; }
        .shtoot { border: 1px solid light-dark(#eee, #333); padding: 4px 6px; border-radius: 4px; margin-bottom: 4px; background: light-dark(white, #1e1e1e); overflow-wrap: anywhere; }
        .shtoot.mine { background: light-dark(#e3f2fd, #1e3a5f); }
        /* A game's system shtoot (see GAME.md): a line of its own, not a message from either member. */
        .shtoot.system { border: none; background: none; text-align: center; color: light-dark(#555, #aaa); font-size: 0.9em; }
        .shtoot.system .game-action { margin: 4px 0 0; padding: 3px 14px; border-radius: 14px; font-size: 0.95em; }
        .shtoot a { color: light-dark(#0066cc, #6ab0ff); text-decoration: none; }
        .shtoot a:hover { text-decoration: underline; }
        textarea { width: 100%; min-height: 2.5em; font-family: inherit; margin-bottom: 0.5em; box-sizing: border-box; }
        button {
          padding: 12px 24px;
          background: #0066cc;
          color: white;
          border: none;
          border-radius: 4px;
          cursor: pointer;
          font-size: 16px;
        }
        button:hover { background: #0052a3; }
        button:active { background: #004080; }
        button:disabled { opacity: 0.6; cursor: default; }
        @media (max-width: 768px) {
          textarea { font-size: 16px; }
        }
        @media (pointer: coarse) {
          textarea { resize: none; }
        }
        .meta { font-size: 0.8em; color: #888; margin-top: 4px; }
        .quote { border-inline-start: 3px solid light-dark(#90caf9, #4a7bb0); padding: 2px 6px; margin-bottom: 4px; font-size: 0.85em; color: light-dark(#555, #aaa); background: light-dark(#f5f5f5, #262626); border-radius: 2px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
        .chip { font-size: 0.85em; padding: 0 6px; border-radius: 10px; border: 1px solid light-dark(#ddd, #444); background: light-dark(#fafafa, #2a2a2a); }
        .chip.mine { border-color: light-dark(#1e88e5, #6ab0ff); background: light-dark(#e3f2fd, #1e3a5f); }
        @keyframes flash { from { background: light-dark(#fff59d, #5d5a1e); } }
        .shtoot.flash { animation: flash 1.2s ease-out; }
        .chip { cursor: pointer; }
        /* On phones a hold replies (see REACTIONS.md), so it doesn't select text: Copy is in the reply strip. */
        @media (pointer: coarse) { .shtoot { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; } }
        .picker { position: fixed; z-index: 10; display: flex; gap: 2px; padding: 4px; border-radius: 22px; background: light-dark(white, #2a2a2a); box-shadow: 0 2px 10px rgba(0,0,0,0.25); }
        .picker[hidden] { display: none; }
        .picker button { width: 40px; height: 40px; margin: 0; padding: 0; font-size: 22px; background: none; border-radius: 50%; }
        .picker button.mine { background: light-dark(#e3f2fd, #1e3a5f); }
        .replying { display: flex; align-items: center; gap: 4px; border-inline-start: 3px solid light-dark(#90caf9, #4a7bb0); padding-inline-start: 6px; font-size: 0.85em; color: light-dark(#555, #aaa); }
        .replying[hidden] { display: none; }
        .replying-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .composer .replying button { flex: none; width: auto; margin: 0; padding: 2px 8px; border-radius: 4px; color: light-dark(#0066cc, #6ab0ff); }
        .loading { color: #888; font-size: 0.9em; padding: 4px 6px; }
        .error { color: red; font-size: 0.9em; }
        .warn { color: red; font-size: 0.85em; margin-left: 4px; }
        .sigwarn { color: red; font-size: 0.85em; margin-inline-start: 6px; }
        .unreadable { color: #888; font-style: italic; }
        .keychange .change {
          margin: 6px 0;
          padding: 8px 10px;
          border: 1px solid #e03131;
          border-radius: 6px;
          background: light-dark(#fff5f5, #2c1414);
          font-family: sans-serif;
          font-size: 13px;
        }
        .keychange p { margin: 0 0 6px; }
        .keychange .code {
          display: grid;
          grid-template-columns: repeat(4, auto);
          justify-content: start;
          gap: 2px 12px;
          margin: 0 0 8px;
          font-family: monospace;
          font-size: 14px;
        }
        .keychange button { margin: 0; width: auto; padding: 4px 10px; }
        /* The compose box looks like one textarea and holds the photo preview, the text
           and the attach button. It takes the direction of what is typed, so the button
           sits at the end of the text: right for English, left for Hebrew. */
        .composer {
          display: flex;
          flex-direction: column;
          gap: 6px;
          border: 1px solid light-dark(#767676, #858585);
          border-radius: 4px;
          padding: 4px;
          margin-bottom: 0.5em;
          /* Not the system color Field, which Safari leaves white in dark mode. #3b3b3b is Chrome's dark Field. */
          background: light-dark(white, #3b3b3b);
        }
        .composer:focus-within { outline: 2px solid light-dark(#0066cc, #6ab0ff); outline-offset: -1px; }
        .composer:has(textarea:dir(rtl)) { direction: rtl; }
        .compose-row { display: flex; align-items: flex-end; gap: 4px; }
        .composer textarea { flex: 1; min-width: 0; border: none; outline: none; background: transparent; color: inherit; margin: 0; padding: 2px; }
        .composer button { padding: 4px; background: none; border-radius: 50%; }
        .composer button:hover, .composer button:active { background: light-dark(#f0f0f0, #2a2a2a); }
        .composer .attach { flex: none; display: flex; color: light-dark(#0066cc, #6ab0ff); }
        .composer .attach[hidden] { display: none; }
        .composer .play { font-size: 20px; line-height: 22px; }
        .preview { position: relative; align-self: flex-start; }
        .preview[hidden] { display: none; }
        .preview img { display: block; max-height: 80px; max-width: 120px; border-radius: 4px; }
        .composer .preview .remove {
          position: absolute;
          top: 2px;
          inset-inline-end: 2px;
          width: 22px;
          height: 22px;
          padding: 0;
          background: rgba(0,0,0,0.6);
          color: white;
          font-size: 12px;
          line-height: 22px;
        }
        /* A shtoot's photo: a grey box until it has loaded. */
        .photo { margin-top: 4px; width: 200px; height: 120px; border-radius: 4px; background: light-dark(#f0f0f0, #2a2a2a); }
        .photo.loaded { width: auto; height: auto; background: none; }
        .photo.failed { display: flex; align-items: center; justify-content: center; color: #888; font-size: 0.85em; }
        .photo img { display: block; max-width: 100%; max-height: 300px; border-radius: 4px; cursor: zoom-in; }
        .viewer { position: fixed; inset: 0; background: rgba(0,0,0,0.9); z-index: 300; display: flex; align-items: center; justify-content: center; cursor: zoom-out; }
        .viewer[hidden] { display: none; }
        .viewer img { max-width: 100%; max-height: 100%; }
        .key-setup {
          display: none;
          position: fixed;
          inset: 0;
          background: rgba(0,0,0,0.6);
          z-index: 200;
          justify-content: center;
          align-items: center;
        }
        .key-setup.open { display: flex; }
        .key-setup-card {
          background: light-dark(white, #1e1e1e);
          padding: 28px;
          border-radius: 10px;
          max-width: 400px;
          width: 90%;
          font-family: sans-serif;
        }
        .key-setup-card h2 { margin-top: 0; font-size: 18px; }
        .key-setup-card p { font-size: 13px; color: light-dark(#444, #bbb); }
        .key-setup-card .choice { display: flex; flex-direction: column; gap: 10px; margin-top: 16px; }
        .key-setup-card .choice button {
          padding: 12px;
          font-size: 14px;
          border-radius: 6px;
          cursor: pointer;
          border: 1px solid light-dark(#0066cc, #6ab0ff);
        }
        .key-setup-card .choice .primary { background: #0066cc; color: white; }
        .key-setup-card .choice .primary:hover { background: #0052a3; }
        .key-setup-card .choice .secondary { background: light-dark(white, #1e1e1e); color: light-dark(#0066cc, #6ab0ff); }
        .key-setup-card .choice .secondary:hover { background: light-dark(#f0f0f0, #2a2a2a); }
        .key-setup-card textarea {
          width: 100%;
          height: 80px;
          font-size: 11px;
          font-family: monospace;
          box-sizing: border-box;
          resize: vertical;
          margin-top: 8px;
        }
        .key-setup-card input[type=text] {
          width: 100%;
          padding: 6px;
          margin: 8px 0;
          box-sizing: border-box;
          font-size: 18px;
          letter-spacing: 4px;
          border: 1px solid light-dark(#ccc, #444);
          border-radius: 4px;
        }
        .key-setup-card .btn-row { display: flex; gap: 8px; margin-top: 10px; }
        .key-setup-card .btn-row button { flex: 1; padding: 10px; font-size: 14px; }
        .key-setup-card .setup-error { color: red; font-size: 0.85em; margin-top: 6px; }
      </style>
      <div class="shtoots"></div>
      <div class="loading" hidden>Loading messages…</div>
      <div class="keychange" hidden></div>
      <div class="composer">
        <div class="replying" hidden>
          <div class="replying-text" dir="auto"></div>
          <button class="copy">Copy</button>
          <button class="cancel-reply" aria-label="Cancel reply">✕</button>
        </div>
        <div class="preview" hidden>
          <img alt="Photo to send">
          <button class="remove" aria-label="Remove photo">✕</button>
        </div>
        <div class="compose-row">
          <textarea dir="auto" placeholder="Say a Shtoot..."></textarea>
          <button class="attach play" aria-label="Play the missile game" title="Play the missile game" hidden>🚀</button>
          <button class="attach camera" aria-label="Take photo" title="Take photo" hidden>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          </button>
          <button class="attach gallery" aria-label="Add photo" title="Add photo">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
          </button>
        </div>
        <input type="file" class="gallery" accept="image/*" hidden>
        <input type="file" class="camera" accept="image/*" capture="environment" hidden>
      </div>
      <button class="send">Send</button>
      <div class="error"></div>
      <div class="viewer" hidden><img alt=""></div>
      <div class="picker" hidden>${REACTIONS.map(e => `<button data-emoji="${e}">${e}</button>`).join('')}</div>

      <div class="key-setup" id="key-setup">
        <div class="key-setup-card">
          <h2>Set up encryption for ${this.userID} <a href="#" id="setup-switch-account" style="font-size:14px;font-weight:normal">switch account</a></h2>
          <p>Shtoot uses end-to-end encryption for private messages. How would you like to set up this device?</p>
          <div class="choice" id="key-setup-choice">
            <button class="primary" id="new-key-btn">Create new key (previous private messages will be unreadable)</button>
            <button class="secondary" id="import-key-btn">Migrate from another device</button>
          </div>
          <div id="key-import-form" style="display:none">
            <p>Export key on your other device and paste the blob:</p>
            <textarea id="setup-blob" placeholder="Paste blob here…"></textarea>
            <input type="text" id="setup-pin" placeholder="Code" autocapitalize="characters" autocomplete="off" spellcheck="false">
            <div class="setup-error" id="setup-error"></div>
            <div class="btn-row">
              <button class="primary" id="setup-import-btn">Import</button>
              <button class="secondary" id="setup-back-btn">Back</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  connectedCallback() {
    emojiReady.then(() => {
      this.shtoots.forEach(s => { delete s._emoji; });
      this._scheduleRender();
    });
    window.addEventListener('shtoot-space', () => {
      this.waitingForSpace = false;
      this.space = this._getSpaceFromRoute();
      this._closePicker();
      this._cancelReply();
      // History was left encrypted until the space was known: decrypt this space's.
      this.shtoots.filter(s => s._deferred && this._inSpace(s)).forEach(s => this._prepare(s));
      this._scheduleRender();
      this._checkKeyChanges();
      this._showPlay();
    });
    // A game started, ended or irun came or went: the Join and Cancel on games' system shtoots change.
    window.addEventListener('shtoot-game', () => this._scheduleRender());
    this.playBtn = this.shadowRoot.querySelector('button.play');
    this.playBtn.onclick = () => document.querySelector('shtoot-game')?.play?.();
    this._showPlay();
    this.textarea = this.shadowRoot.querySelector('textarea');
    this.listEl = this.shadowRoot.querySelector('.shtoots');
    this.loadingEl = this.shadowRoot.querySelector('.loading');
    this.errorEl = this.shadowRoot.querySelector('.error');
    this.keyChangeEl = this.shadowRoot.querySelector('.keychange');
    if (!this.waitingForSpace) this._checkKeyChanges();
    this.sendBtn = this.shadowRoot.querySelector('.send');
    this.sendBtn.onclick = () => this._createShtoot();
    this.attachment = null;
    this._mediaUrls = new Map();
    // Keys of encrypted photos, from their messages' decrypted text: media id -> {mk, miv}.
    this._mediaKeys = new Map();
    this.previewEl = this.shadowRoot.querySelector('.preview');
    for (const kind of ['gallery', 'camera']) {
      const input = this.shadowRoot.querySelector(`input.${kind}`);
      this.shadowRoot.querySelector(`button.${kind}`).onclick = () => input.click();
      input.onchange = () => {
        const file = input.files[0];
        input.value = '';
        if (file) this._attach(file);
      };
    }
    // Pickers on phones often offer the gallery only (the Android app's always does),
    // so phones get a camera button: capture opens the camera. Desktop browsers
    // ignore capture, so they don't.
    this.shadowRoot.querySelector('button.camera').hidden =
      !(window.Capacitor?.isNativePlatform?.() || matchMedia('(pointer: coarse)').matches);
    this.shadowRoot.querySelector('.remove').onclick = () => this._clearAttachment();
    const viewer = this.shadowRoot.querySelector('.viewer');
    viewer.onclick = () => { viewer.hidden = true; };
    this._setUpReactions();
    this.listEl.addEventListener('click', (e) => {
      const action = e.target.closest('.game-action');
      if (action) return document.querySelector('shtoot-game')?.act?.(action.dataset.game);
      if (Date.now() - this._heldAt < AFTER_HOLD_MS) return; // the end of a hold
      const chip = e.target.closest('.chip');
      if (chip) return this._react(chip.closest('.shtoot').dataset.id, chip.dataset.emoji);
      const quote = e.target.closest('.quote');
      if (quote) {
        const original = [...this.listEl.querySelectorAll('.shtoot')].find(el => el.dataset.id === quote.dataset.ref);
        if (!original) return;
        original.scrollIntoView({ behavior: 'smooth', block: 'center' });
        original.classList.remove('flash');
        void original.offsetWidth; // restarts the animation
        original.classList.add('flash');
        return;
      }
      const img = e.target.closest('.photo img');
      if (!img) {
        const el = e.target.closest('.shtoot');
        // Not a link, and not the end of selecting text with the mouse.
        if (el && !e.target.closest('a') && !String(getSelection()) && el.dataset.id !== this._closedFor) this._openPicker(el);
        return;
      }
      viewer.querySelector('img').src = img.src;
      viewer.hidden = false;
    });
    this.textarea.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this._createShtoot();
      }
    };
    // A draft carried over a site switch (see _switchSite).
    const draft = sessionStorage.getItem('draft');
    if (draft) {
      this.textarea.value = draft;
      sessionStorage.removeItem('draft');
    }
    this._watchSite();
    this._registerServiceWorker();
    this._requestNotificationPermission();
    this._loadList().catch(() => {}).finally(() => this._connectWs());
    this._visibilityHandler = () => {
      if (document.visibilityState === 'visible'
          && (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING)) {
        this._reconnectDelay = 0;
        this._connectWs();
      }
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);
    initKeys(this.userID, KEYS_URL).then(keys => {
      if (keys) {
        this.cryptoKeys = keys;
        this._deviceKeyPublished = this._keepDeviceKey();
      } else {
        this._showKeySetup();
      }
    }).catch(() => {});

    this.shadowRoot.getElementById('new-key-btn').onclick = () => this._createNewKey();
    this.shadowRoot.getElementById('import-key-btn').onclick = () => {
      this.shadowRoot.getElementById('key-setup-choice').style.display = 'none';
      this.shadowRoot.getElementById('key-import-form').style.display = 'block';
    };
    this.shadowRoot.getElementById('setup-back-btn').onclick = () => {
      this.shadowRoot.getElementById('key-import-form').style.display = 'none';
      this.shadowRoot.getElementById('key-setup-choice').style.display = 'flex';
      this.shadowRoot.getElementById('setup-error').textContent = '';
    };
    this.shadowRoot.getElementById('setup-import-btn').onclick = () => this._importKey();
    this.shadowRoot.getElementById('setup-switch-account').onclick = (e) => {
      e.preventDefault();
      localStorage.setItem('jwt', '');
      window.location = '/peh/login';
    };
  }

  async _registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      try {
        this.swRegistration = await navigator.serviceWorker.register('/peh/sw.js');
      } catch (e) {
        console.log('Service worker registration failed:', e);
      }
    }
  }

  _requestNotificationPermission() {
    if (!this.notificationRequested && 'Notification' in window && Notification.permission === 'default') {
      this.notificationRequested = true;
      Notification.requestPermission();
    }
  }

  _notify(shtoot) {
    if (shtoot._replay) return;
    // A reaction only to its target's sender, and not a removal (see REACTIONS.md).
    if (shtoot.reaction != null && (!shtoot.reaction || this.shtoots.find(s => s.ID === shtoot.ref)?.userID !== this.userID)) return;
    if ('Notification' in window && Notification.permission === 'granted' && shtoot.userID !== this.userID && shtoot.timestamp > this.connectedAt) {
      const body = shtoot.reaction ? `reacted ${shtoot.reaction}` : shtoot._unreadable || shtoot.text || (shtoot.media ? '📷 Photo' : '');
      const options = {
        body: shtoot._sigBad || this._unsignedAfterSigned(shtoot) ? `${body}\n⚠️ ${SIG_WARNING}` : body,
        tag: shtoot.ID
      };
      if (this.swRegistration) {
        this.swRegistration.showNotification(shtoot.userID, options);
      } else {
        try {
          new Notification(shtoot.userID, options);
        } catch (e) {}
      }
    }
  }

  disconnectedCallback() {
    clearInterval(this._siteTimer);
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ws) this.ws.close();
  }

  decodeJwtResponse(token) {
    let base64Url = token.split('.')[1];
    let base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    let jsonPayload = decodeURIComponent(atob(base64).split('').map(function(c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));

    return JSON.parse(jsonPayload);
  }

  _getSpaceFromRoute() {
    const params = new URLSearchParams(window.location.search);
    return params.get('space');
  }

  _inSpace(s) {
    return this.space ? s.space === this.space : !s.space;
  }

  // At most one render per frame: history arrives as hundreds of messages.
  _scheduleRender() {
    if (this._renderQueued) return;
    this._renderQueued = true;
    requestAnimationFrame(() => {
      this._renderQueued = false;
      this._renderShtoots();
    });
  }

  _renderShtoots() {
    // "Loading messages…" while the open space is still being prepared; with shtoots
    // saved on the device, a connection being set up only says "Connecting…".
    const preparing = this.waitingForSpace || this.shtoots.some(s => s._pending) ||
      (!this.connected && !(this._listLoaded && this.shtoots.length));
    this.loadingEl.textContent = preparing ? 'Loading messages…' : 'Connecting…';
    this.loadingEl.hidden = !preparing && this.connected;
    if (this.waitingForSpace) return;
    const inSpace = this.shtoots.filter(s => this._inSpace(s) && !s._replay);
    const filtered = inSpace.filter(s => !s._pending && !s._deferred && s.reaction == null);
    const oneToOne = this._is1to1Space(this.space);
    const reactions = this._reactionsByTarget(inSpace);
    const byID = new Map(inSpace.map(s => [s.ID, s]));
    // Kept at the bottom if it was there (or it's another space, or we just sent), else where it was: a reaction to an
    // older message re-renders the list without moving it.
    const { scrollTop, scrollHeight, clientHeight } = this.listEl;
    const toBottom = scrollHeight - scrollTop - clientHeight < 40 || this._renderedSpace !== this.space || this._sentSince;
    this._renderedSpace = this.space;
    this._sentSince = false;
    const game = document.querySelector('shtoot-game');
    this.listEl.innerHTML = filtered.map(s => {
      const mine = s.userID === this.userID;
      // Not encrypted or signed, and made by irun: so only these two texts, never what else a server might put there.
      if (isGameNote(s)) {
        const action = game?.actionFor?.(s.game);
        return `<div class="shtoot system" data-id="${this._escapeHtml(s.ID)}">
          <div>${mine ? 'You' : this._escapeHtml(s.userID.split('@')[0])} ${this._escapeHtml(s.text)}</div>
          ${action ? `<button class="game-action" data-game="${this._escapeHtml(s.game)}">${action}</button>` : ''}
          ${this._chips(reactions.get(s.ID))}
          <div class="meta">${new Date(Number(s.timestamp)).toLocaleString()}</div>
        </div>`;
      }
      // The sender is only news in a group: in 1:1 it's whoever isn't you.
      const sender = !mine && !oneToOne ? `${this._escapeHtml(s.userID)} @ ` : '';
      if (s._emoji === undefined) s._emoji = s._unreadable ? '' : emojiFor(s.text);
      const emoji = s._emoji;
      let displayText = s._unreadable
        ? `<span class="unreadable">${this._escapeHtml(s._unreadable)}</span>`
        : (emoji ? `${this._escapeHtml(emoji)} ` : '') + this._linkify(s.text);
      if (!s._encrypted && !s._unreadable && oneToOne) {
        displayText += '<span class="warn">⚠️</span>';
      }
      if (s._sigBad || this._unsignedAfterSigned(s)) displayText += `<span class="sigwarn">${SIG_WARNING}</span>`;
      const photo = s.media ? `<div class="photo" data-media="${this._escapeHtml(s.media.id)}"></div>` : '';
      return `<div class="shtoot${mine ? ' mine' : ''}" data-id="${this._escapeHtml(s.ID)}">
        ${s.ref != null ? this._quote(byID.get(s.ref), s.ref) : ''}
        ${displayText ? `<div dir="auto">${displayText}</div>` : ''}
        ${photo}
        ${this._chips(reactions.get(s.ID))}
        <div class="meta">${sender}${new Date(Number(s.timestamp)).toLocaleString()}</div>
      </div>`;
    }).join('');
    // Photos already shown go back in as they are: new boxes would be 120 px until loaded, and the list, shorter for a
    // moment, would lose its place (a reaction further up would jump to the bottom).
    this.listEl.querySelectorAll('.photo').forEach(el => {
      const shown = this._photoEls.get(el.dataset.media);
      if (shown && !shown.isConnected) el.replaceWith(shown);
      else this._showPhoto(el);
    });
    this.listEl.scrollTop = toBottom ? this.listEl.scrollHeight : scrollTop;
  }

  // Reactions (see REACTIONS.md): per target ID, a Map of each reactor's emoji. A reactor's newest reaction, in
  // Partzoof order, replaces their earlier one; an empty one removes it.
  _reactionsByTarget(shtoots) {
    const byTarget = new Map();
    for (const s of shtoots) {
      if (s.reaction == null || s.ref == null) continue;
      if (!byTarget.has(s.ref)) byTarget.set(s.ref, new Map());
      const reactors = byTarget.get(s.ref);
      reactors.delete(s.userID); // so the order is of each reactor's latest
      if (s.reaction) reactors.set(s.userID, s.reaction);
    }
    return byTarget;
  }

  // Each emoji and how many chose it, in the order first chosen; yours highlighted.
  _chips(reactors) {
    if (!reactors?.size) return '';
    const counts = new Map();
    for (const [who, emoji] of reactors) {
      const c = counts.get(emoji) ?? { n: 0, mine: false };
      c.n++;
      c.mine ||= who === this.userID;
      counts.set(emoji, c);
    }
    return `<div class="chips">${[...counts].map(([emoji, { n, mine }]) =>
      `<span class="chip${mine ? ' mine' : ''}" data-emoji="${this._escapeHtml(emoji)}">${this._escapeHtml(emoji)}${n > 1 ? ` ${n}` : ''}</span>`
    ).join('')}</div>`;
  }

  // The strip above a reply: the original's sender and first line. Tapping it scrolls to the original.
  _quote(target, ref) {
    return `<div class="quote" data-ref="${this._escapeHtml(ref)}" dir="auto">${this._quoteHtml(target)}</div>`;
  }

  _quoteHtml(target) {
    if (!target || target._pending || target._deferred) return 'Original message';
    const who = target.userID === this.userID ? 'You' : target.userID;
    const text = target._unreadable || target.text.split('\n').find(l => l.trim()) || (target.media ? '📷 Photo' : '');
    return `<b>${this._escapeHtml(who)}</b> ${this._escapeHtml(text)}`;
  }

  // Tap a message for the reaction row, hold it (right-click on a computer) to reply. See REACTIONS.md.
  _setUpReactions() {
    this.pickerEl = this.shadowRoot.querySelector('.picker');
    this.replyingEl = this.shadowRoot.querySelector('.replying');
    this._heldAt = 0;
    this.pickerEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (btn) this._react(this.pickerEl.dataset.id, btn.dataset.emoji);
      this._closePicker();
    });
    // Any other tap, a scroll or Escape closes the row.
    // _closedFor: the message whose row this tap closed, so the click that follows doesn't open it again.
    this.shadowRoot.addEventListener('pointerdown', (e) => {
      this._closedFor = null;
      if (this.pickerEl.hidden || e.composedPath().includes(this.pickerEl)) return;
      this._closedFor = this.pickerEl.dataset.id;
      this._closePicker();
    }, true);
    this.listEl.addEventListener('scroll', () => this._closePicker());
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { this._closePicker(); this._cancelReply(); } });

    // A hold: Android's WebView and Chrome also send contextmenu for it, but not every browser does.
    let hold = null;
    const cancelHold = () => { clearTimeout(hold?.timer); hold = null; };
    this.listEl.addEventListener('touchstart', (e) => {
      const el = e.target.closest('.shtoot');
      if (!el || e.touches.length > 1 || e.target.closest('a')) return cancelHold();
      const { clientX: x, clientY: y } = e.touches[0];
      hold = { x, y, timer: setTimeout(() => { this._heldAt = Date.now(); hold = null; this._startReply(el.dataset.id); }, HOLD_MS) };
    }, { passive: true });
    this.listEl.addEventListener('touchmove', (e) => {
      if (hold && Math.hypot(e.touches[0].clientX - hold.x, e.touches[0].clientY - hold.y) > 10) cancelHold();
    }, { passive: true });
    this.listEl.addEventListener('touchend', cancelHold);
    this.listEl.addEventListener('touchcancel', cancelHold);
    this.listEl.addEventListener('contextmenu', (e) => {
      const el = e.target.closest('.shtoot');
      if (!el || e.target.closest('a')) return; // a link keeps the browser's menu
      e.preventDefault();
      if (Date.now() - this._heldAt < AFTER_HOLD_MS) return; // the hold already started the reply
      cancelHold();
      this._heldAt = Date.now();
      this._startReply(el.dataset.id);
    });

    this.replyingEl.querySelector('.cancel-reply').onclick = () => this._cancelReply();
    const copyBtn = this.replyingEl.querySelector('.copy');
    copyBtn.onclick = async () => {
      const target = this.shtoots.find(s => s.ID === this._replyTo);
      if (!target || target._unreadable) return;
      await this._copy(target.text);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
    };
  }

  _openPicker(el) {
    const mine = this._myReaction(el.dataset.id);
    this.pickerEl.querySelectorAll('button').forEach(b => b.classList.toggle('mine', b.dataset.emoji === mine));
    this.pickerEl.dataset.id = el.dataset.id;
    this.pickerEl.hidden = false;
    // Above the message, or below it if there's no room; within the window.
    const r = el.getBoundingClientRect(), p = this.pickerEl.getBoundingClientRect();
    const top = r.top - p.height - 4 >= 0 ? r.top - p.height - 4 : r.bottom + 4;
    const left = Math.max(4, Math.min(el.classList.contains('mine') ? r.right - p.width : r.left, innerWidth - p.width - 4));
    Object.assign(this.pickerEl.style, { top: `${top}px`, left: `${left}px` });
  }

  _closePicker() {
    if (this.pickerEl) this.pickerEl.hidden = true;
  }

  // This user's current reaction to a shtoot, or ''.
  _myReaction(id) {
    return this._reactionsByTarget(this.shtoots.filter(s => s.ref === id && !s._replay)).get(id)?.get(this.userID) ?? '';
  }

  // Reacts with emoji, or removes the reaction if it's the one already there. Not encrypted, even in 1:1: no text.
  async _react(id, emoji) {
    if (!id || !emoji) return;
    this.errorEl.textContent = '';
    try {
      const reaction = this._myReaction(id) === emoji ? '' : emoji;
      const space = this.space || '';
      const myKeys = this.cryptoKeys || await getStoredKeys(this.userID);
      const sig = myKeys ? await signShtoot(myKeys, { from: this.userID, space, text: '', mediaId: null }) : null;
      await gql(this.apiUrl, this.jwt,
        `mutation($userID: ID!, $space: String, $sig: String, $reaction: String, $ref: ID) {
          createShtoot(userID: $userID, text: "", space: $space, sig: $sig, reaction: $reaction, ref: $ref) { ID }
        }`,
        { userID: this.userID, space, sig, reaction, ref: id });
    } catch (err) {
      this.errorEl.textContent = err.message || String(err);
    }
  }

  _startReply(id) {
    const target = this.shtoots.find(s => s.ID === id);
    if (!target) return;
    this._closePicker();
    this._replyTo = id;
    this.replyingEl.querySelector('.replying-text').innerHTML = this._quoteHtml(target);
    this.replyingEl.querySelector('.copy').hidden = !!target._unreadable || !target.text;
    this.replyingEl.hidden = false;
    this.textarea.focus();
  }

  _cancelReply() {
    this._replyTo = null;
    if (this.replyingEl) this.replyingEl.hidden = true;
  }

  async _copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      // Older WebViews: copy from a hidden textarea.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }

  // Loaded photo boxes by media id, put back by _renderShtoots.
  _photoEls = new Map();

  // Fills a shtoot's photo box. Each photo is fetched once per page (the session
  // can't go in an <img src>) and kept as a blob URL.
  async _showPhoto(el) {
    const id = el.dataset.media;
    let url = this._mediaUrls.get(id);
    if (!url) {
      url = fetch(`${MEDIA_URL}/media/${id}`, { headers: { Authorization: `Bearer ${this.jwt}` } })
        .then(res => {
          if (!res.ok) throw new Error(`photo ${res.status}`);
          return res.arrayBuffer();
        })
        .then(buf => {
          // Encrypted photos (1:1 spaces) come with their key in the message.
          const key = this._mediaKeys.get(id);
          return key ? decryptFile(buf, key.mk, key.miv) : buf;
        })
        .then(buf => URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' })));
      this._mediaUrls.set(id, url);
    }
    try {
      const src = await url;
      const img = document.createElement('img');
      img.alt = 'Photo';
      const atBottom = this.listEl.scrollHeight - this.listEl.scrollTop - this.listEl.clientHeight < 40;
      img.onload = () => {
        el.classList.add('loaded');
        this._photoEls.set(id, el);
        // The photo made the list taller: stay at the newest message.
        if (atBottom) this.listEl.scrollTop = this.listEl.scrollHeight;
      };
      // Not an image: an encrypted photo whose key we don't have.
      img.onerror = () => {
        el.classList.add('failed');
        el.textContent = 'Photo unavailable';
      };
      img.src = src;
      el.replaceChildren(img);
    } catch (_) {
      el.classList.add('failed');
      el.textContent = 'Photo unavailable';
    }
  }

  // Shrinks the photo on the device as soon as it is picked: at most 1600 px on its
  // longer side, re-encoded as JPEG. That keeps uploads small and drops EXIF (GPS).
  _attach(file) {
    this.errorEl.textContent = '';
    this._clearAttachment();
    // The picked file is shown at once; shrinking and uploading go on behind it.
    const attachment = { url: URL.createObjectURL(file) };
    this.attachment = attachment;
    this.previewEl.querySelector('img').src = attachment.url;
    this.previewEl.hidden = false;
    attachment.blob = this._shrink(file);
    attachment.blob.catch(() => {
      if (this.attachment !== attachment) return;
      this._clearAttachment();
      this.errorEl.textContent = "Couldn't read that photo.";
    });
    // Uploaded now rather than on Send, so Send rarely waits for it. A photo that
    // is removed instead is deleted by ayin a day later (see MEDIA.md).
    this._startUpload(attachment, this._is1to1Space(this.space) && !!this.cryptoKeys);
  }

  // At most 1600 px on the longer side, re-encoded as JPEG: small, and without EXIF
  // (GPS location included).
  async _shrink(file) {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    // JPEG has no transparency: transparent parts become white, not black.
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) throw new Error("Couldn't read that photo.");
    return blob;
  }

  _clearAttachment() {
    if (this.attachment) URL.revokeObjectURL(this.attachment.url);
    this.attachment = null;
    this.previewEl.hidden = true;
    this.previewEl.querySelector('img').removeAttribute('src');
  }

  // Uploads the photo to ayin and returns its id.
  // The shrunk photo, encrypted (1:1 spaces) with its own key, which goes in the
  // message's encrypted text on Send. Errors are shown on Send, which uploads again.
  _startUpload(attachment, encrypted) {
    attachment.encrypted = encrypted;
    attachment.upload = (async () => {
      const blob = await attachment.blob;
      if (!encrypted) return { id: await this._upload(blob) };
      const file = await encryptFile(blob);
      return { id: await this._upload(new Blob([file.data])), mk: file.mk, miv: file.miv };
    })();
    attachment.upload.catch(() => {});
  }

  async _upload(blob) {
    const res = await fetch(`${MEDIA_URL}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.jwt}` },
      body: blob,
    });
    if (!res.ok) throw new Error(res.status === 413 ? 'That photo is too large.' : "Couldn't upload the photo.");
    return (await res.json()).id;
  }

  _escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => (
      { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[s] || s
    ));
  }

  _linkify(str) {
    const urlPattern = /(https?:\/\/[^\s<]+)/g;
    return this._escapeHtml(str).replace(urlPattern, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  _connectWs() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this.connected = false;
    this.subscribed = false;
    this._scheduleRender();
    const ws = this.ws = new WebSocket(this.wsUrl, 'graphql-transport-ws');
    this.ws.onopen = () => {
      this._reconnectDelay = 0;
      this.connected = true;
      this.errorEl.textContent = '';
      this._scheduleRender();
      this.ws.send(JSON.stringify({
        type: 'connection_init',
        payload: { Authorization: `Bearer ${this.jwt}` }
      }));
    };
    this.ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'connection_ack' && !this.subscribed) {
          // Only what came after the last shtoot this device has (see SYNC.md).
          this.ws.send(JSON.stringify({
            id: '1',
            type: 'subscribe',
            payload: {
              query: `subscription($after: ID) { shtootAdded(after: $after) { ID userID text timestamp space media { id } sig reaction ref game } }`,
              variables: { after: this.shtoots.at(-1)?.ID ?? null },
            }
          }));
          this.subscribed = true;
          this._announceList(false);
        }
        if (msg.type === 'next' && msg.id === '1' && msg.payload && msg.payload.data && msg.payload.data.shtootAdded) {
          const shtoot = this._add(msg.payload.data.shtootAdded);
          if (!shtoot) return; // already here
          this._history?.then(h => h?.saveList(this._listed));
          this._announceList(false);
          await this._prepare(shtoot);
          this._notify(shtoot);
        }
        if (msg.type === 'complete') {
          this.errorEl.textContent = 'Subscription ended';
        }
        if (msg.type === 'error') {
          this.errorEl.textContent = 'Subscription error: ' + JSON.stringify(msg.payload);
        }
      } catch (e) {
        this.errorEl.textContent = 'Bad WS message: ' + e;
      }
    };
    this.ws.onclose = (e) => {
      if (ws !== this.ws) return; // an old socket, already replaced
      if (e.code === 4403) {
        // ozen rejected the session (expired or invalid): sign in again.
        localStorage.setItem('jwt', '');
        window.location = '/peh/login';
        return;
      }
      // A dropped connection is retried under "Loading messages…". Waking from sleep,
      // the first tries fail until the network is back, so it's only an error once
      // the retries reach their longest wait.
      this.connected = false;
      this._scheduleRender();
      this._scheduleReconnect();
      this._checkSite();
      if (this._reconnectDelay >= 10000) this.errorEl.textContent = 'WebSocket closed: ' + (e.reason || e.code);
    };
  }

  // A shtoot is shown once decrypted (_pending until then). History outside the
  // space on screen is never shown on this page, so it stays encrypted
  // (_deferred); new shtoots are always decrypted, for notifications.
  async _prepare(s) {
    const isNew = Number(s.timestamp) > this.connectedAt;
    s._deferred = !isNew && (this.waitingForSpace || !this._inSpace(s));
    if (s._deferred) {
      this._queueBackfill(s);
      return;
    }
    s._pending = true;
    this._scheduleRender();
    try {
      // Checked first: the signature covers the text as ozen has it, encrypted in 1:1.
      await this._checkSignature(s);
      await this._decryptIfE2E(s);
    } catch (_) {
      // Shown as it is rather than hidden behind the loader forever.
    } finally {
      s._pending = false;
      this._scheduleRender();
    }
  }

  // Marks a shtoot whose signature doesn't match the sender's accepted keys (_sigBad),
  // and a second copy of a signed shtoot (_replay), which isn't shown. See IDENTITY.md.
  async _checkSignature(s, force = false) {
    if (!await this._verify(s, force)) return; // nothing to check against yet
    const { _sigStatus: status, _sigN: n } = s;
    s._sigBad = status === 'bad';
    // Maybe their key changed: offer the new one now, not on the next visit.
    if (s._sigBad && s.userID !== this.userID && this._inSpace(s)) {
      clearTimeout(this._keyCheckTimer);
      this._keyCheckTimer = setTimeout(() => this._checkKeyChanges(), 300);
    }
    if (status !== 'valid') return;
    // The same history comes again after a reconnect, with the same IDs.
    this._seenNonces ??= new Map();
    const id = `${s.userID} ${n}`;
    if (this._seenNonces.has(id) && this._seenNonces.get(id) !== s.ID) s._replay = true;
    else this._seenNonces.set(id, s.ID);
  }

  // Checks a shtoot's signature once, against the text as ozen sent it: sets
  // _sigStatus ('valid', 'bad' or 'unsigned') and _sigN, its nonce. With force, again
  // (after a key is accepted). Returns false if there's no accepted key to check with.
  async _verify(s, force = false) {
    if (s._sigStatus && !force) return true;
    const keys = await this._acceptedKeys(s.userID);
    if (!keys.length) return false;
    const { status, n } = await checkShtoot({ ...s, text: s._wireText }, keys);
    s._sigStatus = status;
    s._sigN = n;
    return true;
  }

  // An unsigned shtoot is suspect once its sender has signed: an insider can only add
  // to the end of history, after the sender's real signed shtoots, and can leave a
  // fake unsigned. Shtoots from before signing come earlier and stay unmarked.
  _unsignedAfterSigned(s) {
    if (s.sig && s._sigStatus !== 'unsigned') return false;
    const first = this._firstSigned?.get(s.userID);
    return !!first && first._seq < s._seq;
  }

  _queueFirstSigned(email) {
    const prev = this._senderScans.get(email) || Promise.resolve();
    this._senderScans.set(email, prev.then(() => this._findFirstSigned(email)).catch(() => {}));
  }

  // Finds the sender's first shtoot with a valid signature, in history order, in any
  // space. Usually one check: a sender's first signed shtoot is normally valid. Picks
  // up where it stopped, so the backlog is gone through once per sender.
  async _findFirstSigned(email) {
    const list = this.shtoots;
    if (this._firstSigned.has(email)) return;
    let i = this._scanFrom.get(email) || 0;
    for (; i < list.length; i++) {
      const s = list[i];
      if (s.userID !== email || !s.sig) continue;
      const checked = await this._verify(s);
      if (list !== this.shtoots) return; // reconnected meanwhile: a new list
      if (!checked) break; // no key for them yet: try again with their next shtoot
      if (s._sigStatus === 'valid') {
        this._firstSigned.set(email, s);
        this._scheduleRender();
        return;
      }
    }
    this._scanFrom.set(email, i);
  }

  // The keys a sender's signatures are checked against: those this device has
  // accepted for them. The first time, that's the key kis has for them now; for
  // ourselves, our own key.
  async _acceptedKeys(email) {
    if (email === this.userID) {
      const mine = this.cryptoKeys || await (this._storedKeys ??= getStoredKeys(this.userID));
      if (mine) rememberKey(this.userID, email, mine.publicKeyB64);
    } else if (!knownKeys(this.userID, email).length) {
      this._serverKeys ??= new Map();
      if (!this._serverKeys.has(email)) this._serverKeys.set(email, this._fetchKey(email));
      const key = await this._serverKeys.get(email);
      if (key) rememberKey(this.userID, email, key);
    }
    return knownKeys(this.userID, email);
  }

  // Replaces the device key when it's due and publishes it, then deletes replaced
  // keys whose grace period is over; again every hour while the app stays open.
  _keepDeviceKey() {
    clearInterval(this._deviceKeyTimer);
    this._deviceKeyTimer = setInterval(() => {
      this._deviceKeyPublished = this._publishDeviceKey().then(() => this._retireDeviceKeys());
    }, 60 * 60 * 1000);
    const published = this._publishDeviceKey();
    published.then(() => this._retireDeviceKeys());
    return published;
  }

  // Deletes replaced device keys whose grace period is over, once everything sent to
  // them is in the history store: after that nothing, here or in Kafka, opens those
  // shtoots again (see FORWARD.md). ozen's list of the shtoots the user can see tells
  // when the history replay has brought them all.
  async _retireDeviceKeys() {
    if (this._retiring) return;
    this._retiring = true;
    try {
      const old = await retiringDeviceKeys(this.userID, DEVICE_KEY_GRACE);
      if (!old.length) return;
      const list = this.shtoots;
      const data = await gql(this.apiUrl, this.jwt, 'query { shtoots { ID } }');
      if (!Array.isArray(data?.shtoots)) return;
      const expected = data.shtoots.map(s => s.ID);
      for (let waited = 0; ; waited++) {
        const have = new Set(list.map(s => s.ID));
        if (expected.every(id => have.has(id))) break;
        if (list !== this.shtoots || waited > 300) return; // reconnected, or still missing: next time
        await new Promise(r => setTimeout(r, 1000));
      }
      const oldIds = new Set(await Promise.all(old.map(keyIdOf)));
      const keys = this.cryptoKeys || await (this._storedKeys ??= getStoredKeys(this.userID));
      const history = await this._historyStore();
      if (!keys || !history) return;
      for (const s of list) {
        const env = envelopeOf(s._wireText);
        if (env?.e2e !== 2 || !env.keys || !Object.keys(env.keys).some(id => oldIds.has(id))) continue;
        try { await this._open(s._wireText, keys); } catch (_) {}
      }
      await history.settled();
      await dropDeviceKeys(this.userID, old);
    } catch (err) {
      console.error('Old device keys not deleted yet:', err);
    } finally {
      this._retiring = false;
    }
  }

  // Publishes this device's encryption key to kis, signed by the identity key (see
  // FORWARD.md), unless kis already lists it as it is now. Runs once the identity key
  // is set up; a failure is tried again on the next load.
  async _publishDeviceKey() {
    const keys = this.cryptoKeys;
    if (!keys) return;
    try {
      const mine = await ensureDeviceKey(this.userID, DEVICE_KEY_ROTATION);
      if (mine.publicKeyB64 !== this._myDeviceKey?.publicKeyB64) this._myKeyId = null;
      this._myDeviceKey = mine;
      const fields = { email: this.userID, device: mine.device, publicKey: mine.publicKeyB64, at: mine.at };
      // Checked against the identity key in use now: after "Generate new key…" the
      // same device key is signed again.
      const listed = await checkDeviceKeys(this.userID, this.userID,
        await fetchDeviceKeys(KEYS_URL, this.userID), keys.publicKeyB64);
      if (listed.some(d => d.device === fields.device && d.publicKey === fields.publicKey && d.at === fields.at)) return;
      const sig = await signDeviceKey(keys, fields);
      if (!sig) return;
      await fetch(`${KEYS_URL}/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.jwt}` },
        body: JSON.stringify({ ...fields, sig }),
      });
    } catch (err) {
      console.error('Device key not published:', err);
    }
  }

  // The device keys a message to email may be encrypted to: those kis lists that the
  // latest identity key accepted for email signed (see checkDeviceKeys).
  async _deviceKeys(email) {
    const identity = (await this._acceptedKeys(email)).at(-1);
    return checkDeviceKeys(this.userID, email, await fetchDeviceKeys(KEYS_URL, email), identity);
  }

  _fetchKey(email) {
    return fetchKey(KEYS_URL, email);
  }

  // Whether ozen's key for someone isn't the latest this device accepted. Someone seen
  // for the first time is accepted as they are.
  _keyChanged(email, key) {
    const known = knownKeys(this.userID, email);
    if (!known.length) {
      rememberKey(this.userID, email, key);
      return false;
    }
    return known[known.length - 1] !== key;
  }

  // Shows a box for each member of this space whose key changed, with a button to
  // accept the new one. In 1:1, sending waits for it (see IDENTITY.md).
  async _checkKeyChanges() {
    const space = this.space;
    const members = (space || '').split(',').filter(e => e && e !== this.userID);
    const changed = [];
    for (const email of members) {
      const key = await this._fetchKey(email);
      if (key && this._keyChanged(email, key)) changed.push({ email, key });
    }
    // The code with each new key, to compare with them before accepting it.
    const mine = this.cryptoKeys || await (this._storedKeys ??= getStoredKeys(this.userID));
    for (const c of changed) c.code = mine ? await verificationCode(mine.publicKeyB64, c.key) : [];
    if (space !== this.space) return; // switched away meanwhile
    this.keyChangeEl.innerHTML = changed.map(({ email, code }, i) => `
      <div class="change">
        <p><b>${this._escapeHtml(email)}</b>'s key changed. They may have set up Shtoot again,
        or someone may be trying to read or fake their messages. Before accepting, compare
        this code with them, in person or on a call:</p>
        <div class="code">${code.map(g => `<span>${g}</span>`).join('')}</div>
        <button data-i="${i}">Accept new key</button>
      </div>`).join('');
    this.keyChangeEl.hidden = !changed.length;
    this.keyChangeEl.querySelectorAll('button').forEach(btn => {
      btn.onclick = () => this._acceptKey(changed[btn.dataset.i]);
    });
  }

  async _acceptKey({ email, key }) {
    rememberKey(this.userID, email, key);
    // Their shtoots signed with the new key are valid now, and their first valid one
    // may be earlier.
    for (const s of this.shtoots.filter(s => s.userID === email && s._sigStatus)) {
      await this._checkSignature(s, true);
    }
    this._firstSigned.delete(email);
    this._scanFrom.delete(email);
    this._queueFirstSigned(email);
    this._scheduleRender();
    this.errorEl.textContent = '';
    await this._checkKeyChanges();
  }

  async _decryptIfE2E(shtoot) {
    const parsed = envelopeOf(shtoot.text);
    if (!parsed) return;
    const version = parsed.e2e;
    // _unreadable holds the placeholder shown instead of the text.
    if (version !== 1 && version !== 2) {
      shtoot._unreadable = OUTDATED;
      return;
    }
    shtoot._unreadable = UNREADABLE; // until it opens
    // One key lookup for the whole history, not one per message.
    const keys = this.cryptoKeys || await (this._storedKeys ??= getStoredKeys(this.userID));
    if (!keys) return;
    try {
      shtoot.text = await this._open(shtoot.text, keys);
      shtoot._encrypted = true;
      shtoot._unreadable = '';
    } catch (_) {
      if (version === 2) {
        // History is opened before the device key is published, so look it up here.
        this._myKeyId ??= ensureDeviceKey(this.userID, DEVICE_KEY_ROTATION).then(k => keyIdOf(k.publicKeyB64));
        const wraps = parsed.keys && typeof parsed.keys === 'object' ? parsed.keys : {};
        if (!Object.hasOwn(wraps, await this._myKeyId)) shtoot._unreadable = NOT_FOR_DEVICE;
      }
      return;
    }
    // With a photo, the decrypted text is {t, mk, miv}: the text and the photo's key.
    if (shtoot.media) {
      try {
        const { t, mk, miv } = JSON.parse(shtoot.text);
        if (typeof mk === 'string' && typeof miv === 'string') this._mediaKeys.set(shtoot.media.id, { mk, miv });
        shtoot.text = typeof t === 'string' ? t : '';
      } catch (_) {}
    }
  }

  // This device's history store (see history.js), opened once; null if it can't be.
  _historyStore() {
    return this._history ??= historyKey(this.userID).then(key => openHistory(this.userID, key))
      .catch(err => { console.error('No history store:', err); return null; });
  }

  // An envelope's plaintext: from the history store if this device opened it before,
  // else decrypted and stored. Throws if it can't be opened.
  async _open(envelope, keys) {
    const history = await this._historyStore();
    const saved = history && await history.get(envelope);
    if (saved !== undefined && saved !== null) return saved;
    const plaintext = await decryptMessage(envelope, keys.privateKey, this.userID);
    await history?.put(envelope, plaintext);
    return plaintext;
  }

  // Shtoots of spaces that aren't open are decrypted and stored in the background, a
  // few at a time after the open space has loaded, so the history store has
  // everything before an old key is deleted (see FORWARD.md).
  _queueBackfill(s) {
    if (!envelopeOf(s._wireText)) return;
    this._backfill.push(s);
    this._backfillRun ??= new Promise(r => setTimeout(r, 2000)).then(() => this._runBackfill())
      .catch(() => {}).finally(() => { this._backfillRun = null; });
  }

  async _runBackfill() {
    const keys = this.cryptoKeys || await (this._storedKeys ??= getStoredKeys(this.userID));
    if (!keys) return;
    while (this._backfill.length) {
      const s = this._backfill.shift();
      // Opened meanwhile: _prepare does it.
      if (!s._deferred) continue;
      try { await this._open(s._wireText, keys); } catch (_) {}
      await new Promise(r => setTimeout(r, 10));
    }
  }

  // Adds a shtoot as ozen sent it to the end of the list, unless one with its ID is
  // already there (the first one stays). Returns it, or null. Pushed synchronously so
  // the list keeps receive order: preparing can finish in another order.
  _add(raw) {
    if (!raw || this._ids.has(raw.ID)) return null;
    const saved = listed(raw);
    const s = { ...saved, _seq: this.shtoots.length, _wireText: saved.text }; // _wireText: as signed
    this._ids.add(raw.ID);
    this._listed.push(saved);
    this.shtoots.push(s);
    this._queueFirstSigned(s.userID);
    return s;
  }

  // The shtoots saved on this device, shown before the connection is up; then the
  // subscription continues from the last one.
  async _loadList() {
    const history = await this._historyStore();
    for (const raw of history?.list || []) {
      const s = this._add(raw);
      if (s) this._prepare(s);
    }
    this._listLoaded = true;
    this._announceList(true);
    this._scheduleRender();
  }

  // Tells the space selector the list changed (at most once a frame). local: the
  // device's saved list has just been loaded.
  _announceList(local) {
    if (local) this._announceLocal = true;
    if (this._announceQueued) return;
    this._announceQueued = true;
    requestAnimationFrame(() => {
      this._announceQueued = false;
      const detail = { shtoots: this.shtoots, local: !!this._announceLocal };
      this._announceLocal = false;
      window.dispatchEvent(new CustomEvent('shtoot-list', { detail }));
    });
  }

  // The app uses one site at a time (see CLUSTER.md, config.js). It checks the site it's on every 15 s and whenever the
  // connection drops, and moves to another when this one has failed twice in a row and the other answers: so a phone
  // that's offline stays put. On another site, it goes back to the first (michaelserv) once that has answered for a
  // minute, and never while something is being typed.
  _watchSite() {
    this._siteFailures = 0;
    this._homeSuccesses = 0;
    this._siteTimer = setInterval(() => this._checkSite(), SITE_CHECK_EVERY);
    this._checkSite();
  }

  async _checkSite() {
    if (this._checkingSite) return;
    this._checkingSite = true;
    try {
      if (SITE !== 0) {
        this._homeSuccesses = await siteHealthy(0) ? this._homeSuccesses + 1 : 0;
        if (this._homeSuccesses >= HOME_SUCCESSES && !this.textarea.value.trim()) return this._switchSite(0);
      }
      if (await siteHealthy(SITE)) {
        this._siteFailures = 0;
        return;
      }
      if (++this._siteFailures < SITE_FAILURES) return;
      for (let i = 0; i < SITES.length; i++) {
        if (i !== SITE && await siteHealthy(i)) return this._switchSite(i);
      }
    } finally {
      this._checkingSite = false;
    }
  }

  // Every address comes from the site in config.js, so switching is a reload. The history store makes that quick.
  _switchSite(i) {
    if (this.textarea.value) sessionStorage.setItem('draft', this.textarea.value);
    localStorage.setItem('site', String(i));
    location.reload();
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    // Exponential backoff capped at 10s. Reset to 0 on successful onopen.
    this._reconnectDelay = Math.min((this._reconnectDelay || 500) * 2, 10000);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connectWs();
    }, this._reconnectDelay);
  }

  async _createShtoot() {
    if (this.waitingForSpace || this._sending) return;
    let text = this.textarea.value.trim();
    this.errorEl.textContent = '';
    const attachment = this.attachment;
    if (!text && !attachment) return;
    this._sending = true;
    this.sendBtn.disabled = true;
    this.sendBtn.textContent = 'Sending…';
    try {
      const myKeys = this.cryptoKeys || await getStoredKeys(this.userID);
      // Encrypted in 1:1 only; signed everywhere (see IDENTITY.md).
      const keys = this._is1to1Space(this.space) ? myKeys : null;
      let mediaId = null;
      if (attachment) {
        // Normally already uploaded since it was picked. Again if that failed, or if
        // the space changed between encrypted and not since then.
        if (!attachment.upload || attachment.encrypted !== !!keys) this._startUpload(attachment, !!keys);
        let uploaded;
        try {
          uploaded = await attachment.upload;
        } catch (err) {
          attachment.upload = null;
          throw err;
        }
        mediaId = uploaded.id;
        // The photo's key goes inside the encrypted text (see MEDIA.md).
        if (keys) text = JSON.stringify({ t: text, mk: uploaded.mk, miv: uploaded.miv });
        // Our own photo comes back with the shtoot (maybe before createShtoot returns):
        // show the shrunk copy, as sent, from here: no download or decryption.
        this._mediaUrls.set(mediaId, attachment.blob.then(blob => URL.createObjectURL(blob)));
      }
      if (keys) {
        // Encrypted to the key this device accepted for them: if ozen now has another,
        // the user accepts it first (see IDENTITY.md). Notes to yourself use your own.
        const recipientEmail = this._getRecipientEmail(this.space);
        let recipientKey = keys.publicKeyB64;
        if (recipientEmail) {
          recipientKey = await this._fetchKey(recipientEmail);
          if (!recipientKey) throw new Error(`No public key found for ${recipientEmail}`);
          if (this._keyChanged(recipientEmail, recipientKey)) {
            this._checkKeyChanges();
            throw new Error(`${recipientEmail}'s key changed. Accept it above to send.`);
          }
        }
        text = await this._encrypt(text, recipientEmail, recipientKey, keys);
      }
      const space = this.space || '';
      const sig = myKeys ? await signShtoot(myKeys, { from: this.userID, space, text, mediaId }) : null;
      const ref = this._replyTo;
      this._sentSince = true; // our shtoot may come back before createShtoot returns
      await gql(this.apiUrl, this.jwt,
        `mutation($userID: ID!, $text: String!, $space: String, $mediaId: ID, $sig: String, $ref: ID) {
          createShtoot(userID: $userID, text: $text, space: $space, mediaId: $mediaId, sig: $sig, ref: $ref) { ID }
        }`,
        { userID: this.userID, text, space, mediaId, sig, ref });
      if (this._replyTo === ref) this._cancelReply();
      this.textarea.value = '';
      if (attachment && this.attachment === attachment) this._clearAttachment();
    } catch (err) {
      this.errorEl.textContent = err.message || String(err);
    } finally {
      this._sending = false;
      this.sendBtn.disabled = false;
      this.sendBtn.textContent = 'Send';
    }
  }

  // Version 2, to each device of theirs and of ours (see FORWARD.md). Version 1, to
  // their identity key, if they have no device key yet (an app from before), or if
  // this device has none.
  async _encrypt(text, recipientEmail, recipientKey, keys) {
    await this._deviceKeyPublished;
    const thisDevice = this._myDeviceKey?.publicKeyB64;
    const theirs = recipientEmail ? await this._deviceKeys(recipientEmail) : [];
    if (thisDevice && (theirs.length || !recipientEmail)) {
      const ours = await this._deviceKeys(this.userID);
      return encryptForDevices(text, [...theirs, ...ours].map(d => d.publicKey).concat(thisDevice));
    }
    return encryptForSpace(text, this.userID, recipientKey, keys);
  }

  _showKeySetup() {
    this.shadowRoot.getElementById('key-setup').classList.add('open');
  }

  _hideKeySetup() {
    this.shadowRoot.getElementById('key-setup').classList.remove('open');
  }

  async _createNewKey() {
    const btn = this.shadowRoot.getElementById('new-key-btn');
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      this.cryptoKeys = await createNewKey(this.userID, KEYS_URL);
      this._deviceKeyPublished = this._keepDeviceKey();
      this._hideKeySetup();
    } catch (e) {
      if (e.message === 'unauthorized') {
        // Sign-in token expired. The new key is stored and is published on the next load.
        localStorage.setItem('jwt', '');
        window.location = '/peh/login';
        return;
      }
      btn.disabled = false;
      btn.textContent = 'This is my first device';
    }
  }

  async _importKey() {
    const blob = this.shadowRoot.getElementById('setup-blob').value.trim();
    const pin = this.shadowRoot.getElementById('setup-pin').value.trim();
    const errEl = this.shadowRoot.getElementById('setup-error');
    errEl.textContent = '';

    if (!blob || !pin) {
      errEl.textContent = 'Please enter both the blob and code.';
      return;
    }

    const btn = this.shadowRoot.getElementById('setup-import-btn');
    btn.disabled = true;
    btn.textContent = 'Importing…';

    try {
      await importKeyBundle(blob, pin, this.userID);
      this.cryptoKeys = await initKeys(this.userID, KEYS_URL);
      this._deviceKeyPublished = this._keepDeviceKey();
      this._hideKeySetup();
    } catch (_) {
      errEl.textContent = 'Import failed — check your blob and code.';
      btn.disabled = false;
      btn.textContent = 'Import';
    }
  }

  // 🚀 in a space of you and one other (not notes to yourself).
  _showPlay() {
    const members = new Set((this.space || '').split(',').map(m => m.trim()).filter(Boolean));
    this.playBtn.hidden = !(members.size === 2 && members.has(this.userID));
  }

  // You and one other, or you alone (notes to yourself, encrypted to your own key).
  _is1to1Space(space) {
    return !!space && space.split(',').length <= 2;
  }

  _getRecipientEmail(space) {
    return space.split(',').find(e => e !== this.userID);
  }
}

customElements.define('shtoot-peh', ShtootPeh);
