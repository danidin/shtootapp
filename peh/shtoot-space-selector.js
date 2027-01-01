class ShtootSpaceSelector extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    // shtoot-peh's list, which it announces with 'shtoot-list' events (see SYNC.md).
    this.shtoots = [];
    this.jwt = localStorage.getItem('jwt');
    this.userID = this.decodeJwtResponse(this.jwt).email;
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
    this._onList = (e) => {
      this.shtoots = e.detail.shtoots;
      this._renderSpaces();
      // The device's saved list is enough to pick the space at once; a first load
      // waits for history to arrive from ozen.
      if (e.detail.local && this.shtoots.length) this._decideDefaultSpace();
      else this._scheduleDefaultSpace();
    };
    window.addEventListener('shtoot-list', this._onList);
    // In case shtoot-peh announced its saved list before this was ready.
    const peh = document.querySelector('shtoot-peh');
    if (peh?._listLoaded) this._onList({ detail: { shtoots: peh.shtoots, local: true } });
  }

  disconnectedCallback() {
    window.removeEventListener('shtoot-list', this._onList);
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
      if (!s.space || s.reaction != null) return; // a reaction doesn't move its space (see REACTIONS.md)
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

  // With no ?space in the URL, pick the space: the last in the list, or Public if
  // there is none. On a first load, once history has arrived from ozen (no end
  // marker: taken as done after a quiet half second). Decided once per page load;
  // shtoot-peh shows nothing until the 'shtoot-space' event.
  _scheduleDefaultSpace() {
    if (this.spaceDecided || new URLSearchParams(window.location.search).has('space')) return;
    clearTimeout(this.defaultSpaceTimer);
    this.defaultSpaceTimer = setTimeout(() => this._decideDefaultSpace(), 500);
  }

  _decideDefaultSpace() {
    clearTimeout(this.defaultSpaceTimer);
    if (this.spaceDecided || new URLSearchParams(window.location.search).has('space')) return;
    this.spaceDecided = true;
    const spaces = this._getSpaces();
    if (spaces.length) {
      const params = new URLSearchParams(window.location.search);
      params.set('space', spaces[spaces.length - 1]);
      history.replaceState(null, '', '?' + params.toString());
      this._renderSpaces();
    }
    window.dispatchEvent(new CustomEvent('shtoot-space'));
  }

  _escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => (
      { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[s] || s
    ));
  }
}

customElements.define('shtoot-space-selector', ShtootSpaceSelector);
