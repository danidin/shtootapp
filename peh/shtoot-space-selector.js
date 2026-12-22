import { GRAPHQL_WS_URL } from './config.js';

class ShtootSpaceSelector extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shtoots = [];
    this.jwt = localStorage.getItem('jwt');
    this.userID = this.decodeJwtResponse(this.jwt).email;
    this.wsUrl = GRAPHQL_WS_URL;
    this.ws = null;
    this.subscribed = false;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .space-list { list-style: none; margin: 0; padding: 0; font-family: sans-serif; }
        .space-item { padding: 8px 12px; cursor: pointer; border-bottom: 1px solid light-dark(#eee, #333); }
        .space-item:hover { background: light-dark(#f0f0f0, #2a2a2a); }
        .space-item.active { background: light-dark(#e0e7ff, #2a3550); }
      </style>
      <ul class="space-list"></ul>
    `;
  }

  connectedCallback() {
    this.listEl = this.shadowRoot.querySelector('.space-list');
    this._renderSpaces();
    this._connectWs();
  }

  disconnectedCallback() {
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

  // Ordered by each space's last message, oldest first. Shtoots arrive in
  // Partzoof order, so re-adding a space moves it to the end.
  _getSpaces() {
    const spaces = new Set();
    this.shtoots.forEach(s => {
      if (!s.space) return;
      spaces.delete(s.space);
      spaces.add(s.space);
    });
    return Array.from(spaces);
  }

  _formatSpaceTitle(space) {
    return space
      .split(',')
      .filter(email => email.trim() !== this.userID)
      .join(', ') || space;
  }

  _renderSpaces() {
    const currentSpace = new URLSearchParams(window.location.search).get('space');
    const spaces = this._getSpaces();

    // Include current space even if no messages yet
    if (currentSpace && !spaces.includes(currentSpace)) {
      spaces.unshift(currentSpace);
    }

    // Public is listed only while there is no other space.
    let html = '';
    if (!spaces.length) {
      html = `<li class="space-item ${!currentSpace ? 'active' : ''}" data-space="">Public</li>`;
    }

    html += spaces.map(space => {
      const isActive = space === currentSpace ? 'active' : '';
      const title = this._escapeHtml(this._formatSpaceTitle(space));
      return `<li class="space-item ${isActive}" data-space="${this._escapeHtml(space)}">${title}</li>`;
    }).join('');

    this.listEl.innerHTML = html;

    this.listEl.querySelectorAll('.space-item').forEach(item => {
      item.onclick = () => {
        const space = item.dataset.space;
        const params = new URLSearchParams(window.location.search);
        if (space) {
          params.set('space', space);
        } else {
          params.delete('space');
        }
        window.location.search = params.toString();
      };
    });
  }

  // With no ?space in the URL, pick the space once history has arrived (no end
  // marker: taken as done after a quiet half second): the last in the list, or
  // Public if there is none. Decided once per page load; shtoot-peh shows
  // nothing until the 'shtoot-space' event.
  _scheduleDefaultSpace() {
    if (this.spaceDecided || new URLSearchParams(window.location.search).has('space')) return;
    clearTimeout(this.defaultSpaceTimer);
    this.defaultSpaceTimer = setTimeout(() => {
      this.spaceDecided = true;
      const spaces = this._getSpaces();
      if (spaces.length) {
        const params = new URLSearchParams(window.location.search);
        params.set('space', spaces[spaces.length - 1]);
        history.replaceState(null, '', '?' + params.toString());
        this._renderSpaces();
      }
      window.dispatchEvent(new CustomEvent('shtoot-space'));
    }, 500);
  }

  _escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => (
      { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[s] || s
    ));
  }

  _connectWs() {
    this.ws = new WebSocket(this.wsUrl, 'graphql-transport-ws');
    this.ws.onopen = () => {
      this.ws.send(JSON.stringify({
        type: 'connection_init',
        payload: { Authorization: `Bearer ${this.jwt}` }
      }));
    };
    this.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'connection_ack' && !this.subscribed) {
          this.ws.send(JSON.stringify({
            id: '1',
            type: 'subscribe',
            payload: {
              query: `subscription { shtootAdded { ID userID text timestamp space } }`
            }
          }));
          this.subscribed = true;
          this._scheduleDefaultSpace();
        }
        if (msg.type === 'next' && msg.id === '1' && msg.payload && msg.payload.data && msg.payload.data.shtootAdded) {
          this.shtoots.push(msg.payload.data.shtootAdded);
          // At most one render per frame: history arrives as hundreds of messages.
          if (!this.renderQueued) {
            this.renderQueued = true;
            requestAnimationFrame(() => { this.renderQueued = false; this._renderSpaces(); });
          }
          this._scheduleDefaultSpace();
        }
      } catch (e) {
        console.error('ShtootSpaceSelector WS error:', e);
      }
    };
    this.ws.onerror = (e) => console.error('WebSocket error', e);
    this.ws.onclose = (e) => console.log('WebSocket closed', e.code);
  }
}

customElements.define('shtoot-space-selector', ShtootSpaceSelector);
