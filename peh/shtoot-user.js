import { getStoredKeys, exportKeyBundle, importKeyBundle, createNewKey, initKeys } from './crypto.js';
import { KEYS_URL, MEITAR_URL } from './config.js';
import { fetchKey, knownKeys, normalizeSpace, rememberKey, verificationCode } from './identity.js';

class ShtootUser extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.jwt = localStorage.getItem('jwt');
    const payload = this.decodeJwtResponse(this.jwt);
    this.userID = payload.email;
    this.name = payload.name || this.userID;
    this.picture = payload.picture;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .user-badge {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 12px;
          font-family: sans-serif;
        }
        .avatar {
          width: 40px;
          height: 40px;
          border-radius: 50%;
          background: light-dark(#ccc, #444);
        }
        .user-info {
          display: flex;
          flex-direction: column;
        }
        .user-name {
          font-weight: 500;
          font-size: 14px;
        }
        .user-email {
          font-size: 12px;
          color: light-dark(#666, #aaa);
        }
        button {
          margin-top: 8px;
          padding: 6px 12px;
          cursor: pointer;
          border: 1px solid light-dark(#ccc, #444);
          background: light-dark(white, #1e1e1e);
          border-radius: 4px;
          display: block;
          width: 100%;
          text-align: left;
        }
        button:hover { background: light-dark(#f0f0f0, #2a2a2a); }
        .modal {
          display: none;
          position: fixed;
          top: 0; left: 0; right: 0; bottom: 0;
          background: rgba(0,0,0,0.5);
          z-index: 100;
          justify-content: center;
          align-items: center;
        }
        .modal.open { display: flex; }
        .modal-content {
          background: light-dark(white, #1e1e1e);
          padding: 20px;
          border-radius: 8px;
          max-width: 480px;
          width: 90%;
          box-sizing: border-box;
          font-family: sans-serif;
        }
        .modal-content h3 { margin-top: 0; font-size: 16px; }
        .modal-content p { font-size: 13px; margin: 6px 0; }
        .modal-content textarea {
          width: 100%;
          height: 90px;
          font-size: 11px;
          font-family: monospace;
          box-sizing: border-box;
          resize: vertical;
        }
        .modal-content input[type=text] {
          width: 100%;
          padding: 6px;
          margin: 8px 0;
          box-sizing: border-box;
          font-size: 16px;
          font-family: monospace;
          letter-spacing: 1px;
          border: 1px solid light-dark(#ccc, #444);
          border-radius: 4px;
        }
        /* On its own line, in one piece: XXXX-XXXX-XXXX-XXXX. Monospace tells 0 from O. */
        .pin {
          display: block;
          white-space: nowrap;
          user-select: all;
          font-family: monospace;
          font-size: 18px;
          font-weight: bold;
          letter-spacing: 1px;
          margin: 8px 0;
          color: light-dark(#0066cc, #6ab0ff);
        }
        /* The verification code: 12 groups of 5 digits, in rows of four. */
        .code {
          display: grid;
          grid-template-columns: repeat(4, auto);
          justify-content: start;
          gap: 4px 14px;
          margin: 12px 0;
          font-family: monospace;
          font-size: 18px;
        }
        .btn-row {
          display: flex;
          gap: 8px;
          margin-top: 12px;
        }
        .btn-row button {
          margin-top: 0;
          width: auto;
          flex: 1;
        }
        .btn-primary {
          background: #0066cc;
          color: white;
          border-color: #0066cc;
        }
        .btn-primary:hover { background: #0052a3; }
        .btn-danger {
          background: #e03131;
          color: white;
          border-color: #e03131;
        }
        .btn-danger:hover { background: #c92a2a; }
        .modal-content ul { font-size: 13px; margin: 6px 0; padding-inline-start: 18px; }
        .modal-content li { margin: 4px 0; }
        .error { color: red; font-size: 0.85em; margin-top: 6px; }
        /* Bottom right of the profile sidebar (.sidebar-right is its positioned box). */
        .app-version {
          position: absolute;
          right: 12px;
          bottom: calc(12px + env(safe-area-inset-bottom));
          font-family: sans-serif;
          font-size: 12px;
          color: #888;
        }
        .app-version:empty { display: none; }
      </style>
      <div class="user-badge">
        ${this.picture ? `<img class="avatar" src="${this._escapeHtml(this.picture)}" alt="avatar">` : '<div class="avatar"></div>'}
        <div class="user-info">
          <span class="user-name">${this._escapeHtml(this.name)}</span>
          <span class="user-email">${this._escapeHtml(this.userID)}</span>
        </div>
      </div>
      <button id="logout">Log Out</button>
      <button id="export-key">Export key…</button>
      <button id="import-key">Import key…</button>
      <button id="verify-key" hidden></button>
      <button id="new-key">Generate new key…</button>
      <!-- Filled in by the Android build (android/scripts/sync-peh.js); empty on the web. -->
      <div class="app-version"></div>

      <div class="modal" id="export-modal">
        <div class="modal-content">
          <h3>Export Key to New Device</h3>
          <p>Copy this blob to your new device:</p>
          <textarea id="export-blob" readonly></textarea>
          <p>Code: <span class="pin" id="export-pin"></span></p>
          <p><small>Keep the code separate from the blob. You'll need both to import on the new device.</small></p>
          <div class="btn-row">
            <button class="btn-primary" id="copy-blob">Copy blob</button>
            <button id="copy-pin">Copy code</button>
            <button id="close-export">Close</button>
          </div>
        </div>
      </div>

      <div class="modal" id="new-key-modal">
        <div class="modal-content">
          <h3>Generate a new key?</h3>
          <p>Do this only if you think your key, or an export of it, got into the wrong hands.</p>
          <ul>
            <li>Messages already on your devices stay readable there. A device you add
              later can't read them.</li>
            <li>Your contacts will see that your key changed, and have to accept the new one
              before they can send you encrypted messages. Compare codes with them.</li>
            <li>Your other devices keep the old key. Export the new key here and import it
              on each of them.</li>
          </ul>
          <p>This can't be undone.</p>
          <div id="new-key-error" class="error"></div>
          <div class="btn-row">
            <button class="btn-danger" id="do-new-key">Generate new key</button>
            <button id="close-new-key">Cancel</button>
          </div>
        </div>
      </div>

      <div class="modal" id="verify-modal">
        <div class="modal-content">
          <h3>Compare codes</h3>
          <p id="verify-text"></p>
          <div class="code" id="verify-code"></div>
          <div class="btn-row">
            <button id="close-verify">Close</button>
          </div>
        </div>
      </div>

      <div class="modal" id="import-modal">
        <div class="modal-content">
          <h3>Import Key from Another Device</h3>
          <p>Paste the blob from your old device:</p>
          <textarea id="import-blob" placeholder="Paste blob here…"></textarea>
          <input type="text" id="import-pin" placeholder="Code" autocapitalize="characters" autocomplete="off" spellcheck="false">
          <div id="import-error" class="error"></div>
          <div class="btn-row">
            <button class="btn-primary" id="do-import">Import</button>
            <button id="close-import">Cancel</button>
          </div>
        </div>
      </div>
    `;
  }

  connectedCallback() {
    this.shadowRoot.getElementById('logout').onclick = async () => {
      // On Android, take this phone's push token back from meitar, so a signed-out phone gets no notifications for
      // this account (see FCM.md). Best effort, and never more than two seconds: signing out doesn't depend on it.
      const token = localStorage.getItem('fcm-token');
      const jwt = localStorage.getItem('jwt');
      if (token && jwt) {
        await Promise.race([
          fetch(`${MEITAR_URL}/fcm-token`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${jwt}` },
            body: JSON.stringify({ token }),
          }).catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 2000)),
        ]);
      }
      localStorage.removeItem('fcm-token-sent');
      localStorage.setItem('jwt', '');
      window.location = '/peh/login';
    };

    this.shadowRoot.getElementById('export-key').onclick = () => this._doExport();
    this.shadowRoot.getElementById('import-key').onclick = () => {
      this.shadowRoot.getElementById('import-modal').classList.add('open');
    };

    this.shadowRoot.getElementById('close-export').onclick = () => {
      this.shadowRoot.getElementById('export-modal').classList.remove('open');
    };
    for (const [id, label, text] of [
      ['copy-blob', 'Copy blob', () => this.shadowRoot.getElementById('export-blob').value],
      ['copy-pin', 'Copy code', () => this.shadowRoot.getElementById('export-pin').textContent],
    ]) {
      const btn = this.shadowRoot.getElementById(id);
      btn.onclick = () => navigator.clipboard.writeText(text()).then(() => {
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = label; }, 2000);
      });
    }

    this.shadowRoot.getElementById('close-import').onclick = () => {
      this.shadowRoot.getElementById('import-modal').classList.remove('open');
      this.shadowRoot.getElementById('import-error').textContent = '';
    };
    this.shadowRoot.getElementById('do-import').onclick = () => this._doImport();

    this.shadowRoot.getElementById('new-key').onclick = () => {
      this.shadowRoot.getElementById('new-key-modal').classList.add('open');
    };
    this.shadowRoot.getElementById('close-new-key').onclick = () => {
      this.shadowRoot.getElementById('new-key-modal').classList.remove('open');
      this.shadowRoot.getElementById('new-key-error').textContent = '';
    };
    this.shadowRoot.getElementById('do-new-key').onclick = () => this._doNewKey();

    this.shadowRoot.getElementById('verify-key').onclick = () => this._doVerify();
    this.shadowRoot.getElementById('close-verify').onclick = () => {
      this.shadowRoot.getElementById('verify-modal').classList.remove('open');
    };
    this._updateVerifyButton();
    window.addEventListener('shtoot-space', () => this._updateVerifyButton());
  }

  // The other person in the 1:1 space on screen, or null.
  _contact() {
    const members = normalizeSpace(new URLSearchParams(window.location.search).get('space')).split(',').filter(Boolean);
    const others = members.filter(e => e !== this.userID);
    return members.length <= 2 && others.length === 1 ? others[0] : null;
  }

  _updateVerifyButton() {
    const contact = this._contact();
    const btn = this.shadowRoot.getElementById('verify-key');
    btn.hidden = !contact;
    btn.textContent = contact ? `Compare codes with ${contact}…` : '';
  }

  // The code for our key and the one this device accepted for the contact (see
  // IDENTITY.md). With none accepted yet, the key kis has is accepted, as on first
  // sight anywhere else.
  async _doVerify() {
    const contact = this._contact();
    if (!contact) return;
    const mine = await getStoredKeys(this.userID);
    if (!knownKeys(this.userID, contact).length) {
      const key = await fetchKey(KEYS_URL, contact);
      if (key) rememberKey(this.userID, contact, key);
    }
    const theirs = knownKeys(this.userID, contact).at(-1);
    const textEl = this.shadowRoot.getElementById('verify-text');
    const codeEl = this.shadowRoot.getElementById('verify-code');
    codeEl.innerHTML = '';
    if (!mine) {
      textEl.textContent = 'There is no key on this device yet.';
    } else if (!theirs) {
      textEl.textContent = `${contact} hasn't set up encryption yet.`;
    } else {
      textEl.textContent = `Compare these numbers with ${contact}, in person or on a call. If they match, no one has swapped your keys. They change if either of you sets Shtoot up again.`;
      codeEl.innerHTML = (await verificationCode(mine.publicKeyB64, theirs)).map(g => `<span>${g}</span>`).join('');
    }
    this.shadowRoot.getElementById('verify-modal').classList.add('open');
  }

  async _doExport() {
    const stored = await getStoredKeys(this.userID);
    if (!stored) {
      alert('No encryption key found. Send a message first to generate one.');
      return;
    }
    try {
      const { blob, pin } = await exportKeyBundle(stored);
      this.shadowRoot.getElementById('export-blob').value = blob;
      this.shadowRoot.getElementById('export-pin').textContent = pin;
      this.shadowRoot.getElementById('export-modal').classList.add('open');
    } catch (e) {
      alert('Export failed: ' + e.message);
    }
  }

  // Replaces this device's key with a new one, published to ozen, after the warning.
  async _doNewKey() {
    const btn = this.shadowRoot.getElementById('do-new-key');
    const errEl = this.shadowRoot.getElementById('new-key-error');
    btn.disabled = true;
    btn.textContent = 'Generating…';
    errEl.textContent = '';
    try {
      await createNewKey(this.userID, KEYS_URL);
      window.location.reload();
    } catch (e) {
      // 'unauthorized': the key is stored, and is published after signing in again.
      errEl.textContent = e.message === 'unauthorized'
        ? 'New key made, but your session expired: sign in again to publish it.'
        : 'Generating a key failed: ' + e.message;
      btn.disabled = false;
      btn.textContent = 'Generate new key';
    }
  }

  async _doImport() {
    const blob = this.shadowRoot.getElementById('import-blob').value.trim();
    const pin = this.shadowRoot.getElementById('import-pin').value.trim();
    const errEl = this.shadowRoot.getElementById('import-error');
    errEl.textContent = '';

    if (!blob || !pin) {
      errEl.textContent = 'Please enter both the blob and code.';
      return;
    }

    const btn = this.shadowRoot.getElementById('do-import');
    btn.disabled = true;
    btn.textContent = 'Importing…';

    try {
      await importKeyBundle(blob, pin, this.userID);
      await initKeys(this.userID, KEYS_URL);
      alert('Key imported! The page will reload.');
      window.location.reload();
    } catch (_) {
      errEl.textContent = 'Import failed — check your blob and code.';
      btn.disabled = false;
      btn.textContent = 'Import';
    }
  }

  decodeJwtResponse(token) {
    let base64Url = token.split('.')[1];
    let base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    let jsonPayload = decodeURIComponent(atob(base64).split('').map(function(c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
    return JSON.parse(jsonPayload);
  }

  _escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => (
      { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[s] || s
    ));
  }
}

customElements.define('shtoot-user', ShtootUser);
