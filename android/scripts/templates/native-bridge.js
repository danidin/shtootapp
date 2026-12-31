/**
 * Shims the Web Notifications API with Capacitor LocalNotifications so the
 * unchanged shtoot-peh.js code that calls `new Notification(...)` works inside
 * the Android WebView.
 *
 * shtoot-peh.js calls:
 *   - 'Notification' in window  (feature detect)
 *   - Notification.permission
 *   - Notification.requestPermission()
 *   - this.swRegistration.showNotification(title, { body, tag })
 *   - new Notification(title, options)
 *
 * sw.js never runs inside Capacitor — sync-peh.js drops the registration call —
 * so the swRegistration branch is dead; only the direct `new Notification`
 * branch matters here.
 */

import { MEITAR_URL } from './config.js';

const Plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
const LocalNotifications = Plugins.LocalNotifications || null;
const PushNotifications = Plugins.PushNotifications || null;
const ShtootBridge = Plugins.ShtootBridge || null;

// Tell native which space the user is currently looking at, so
// ShtootMessagingService can suppress notifications for that space while in
// foreground but still surface other-space messages. Re-asserted on
// visibilitychange in case the user returned via the launcher.
//
// On the way back, also drain any pending-space that the FCM service stashed
// when the user tapped a notification — navigate there if it's a different
// space than the one we're currently on.
if (ShtootBridge) {
  const reportSpace = () => {
    const space = new URLSearchParams(window.location.search).get('space') || '';
    ShtootBridge.setCurrentSpace({ space }).catch(() => {});
  };
  const consumePending = async () => {
    try {
      const { space } = await ShtootBridge.consumePendingSpace();
      // Server never sends FCM for the public space, so an empty pending-space
      // means "nothing was stashed" — not "navigate to public".
      if (!space) return;
      const current = new URLSearchParams(window.location.search).get('space') || '';
      if (space === current) return;
      const params = new URLSearchParams(window.location.search);
      params.set('space', space);
      window.location.search = params.toString();
    } catch (_) {}
  };
  reportSpace();
  consumePending();
  // The space selector picked the space after history loaded.
  window.addEventListener('shtoot-space', reportSpace);
  // Fired by MainActivity.onNewIntent on notification tap.
  document.addEventListener('shtootPendingSpace', consumePending);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      reportSpace();
      consumePending();
    }
  });
}

// FCM push registration: on launch, ask for permission, register with FCM, then
// give the token to meitar so it can target this device (see FCM.md). The same
// WebSocket flow continues to drive in-app updates; FCM only fires when the
// WebView is suspended or killed and a message arrives.
if (PushNotifications) {
  const emailOf = (jwt) => {
    try {
      return JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email || null;
    } catch (_) {
      return null;
    }
  };

  // Sent only when the token or the user changed since the last time it was sent: every launch and every space
  // switch loads this page again, and the plugin reports one token twice at once. Log Out (shtoot-user.js) takes
  // 'fcm-token' back from meitar and forgets 'fcm-token-sent'.
  const sendToken = async (token) => {
    const jwt = localStorage.getItem('jwt');
    const email = jwt && emailOf(jwt);
    if (!email) return;
    localStorage.setItem('fcm-token', token);
    const sent = `${email} ${token}`;
    if (localStorage.getItem('fcm-token-sent') === sent) return;
    // Marked before the request, so the second report finds it.
    localStorage.setItem('fcm-token-sent', sent);
    try {
      const res = await fetch(`${MEITAR_URL}/fcm-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${jwt}` },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) throw new Error(`meitar answered ${res.status}`);
    } catch (_) {
      // Sent again on the next load.
      if (localStorage.getItem('fcm-token-sent') === sent) localStorage.removeItem('fcm-token-sent');
    }
  };

  PushNotifications.addListener('registration', (t) => {
    if (t && t.value) sendToken(t.value);
  });
  PushNotifications.addListener('registrationError', (err) => {
    console.error('PushNotifications registration error', err);
  });
  // Foreground data-only messages are also delivered to ShtootMessagingService
  // (which suppresses notify when in foreground); the WebSocket handles UI.
  PushNotifications.addListener('pushNotificationReceived', () => {});
  PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    const shtootId = action && action.notification && action.notification.data && action.notification.data.shtootId;
    if (shtootId) {
      try { localStorage.setItem('pendingShtootId', shtootId); } catch (_) {}
    }
  });

  const registerPush = async () => {
    try {
      let perm = await PushNotifications.checkPermissions();
      if (perm.receive !== 'granted') {
        perm = await PushNotifications.requestPermissions();
      }
      if (perm.receive === 'granted') {
        await PushNotifications.register();
      }
    } catch (e) {
      console.error('PushNotifications setup failed', e);
    }
  };

  // Defer until JWT is present (login completed). Polling is cheap and avoids
  // a tight coupling with the login page's success path.
  const waitForJwt = () => {
    if (localStorage.getItem('jwt')) {
      registerPush();
    } else {
      setTimeout(waitForJwt, 500);
    }
  };
  waitForJwt();
}

if (LocalNotifications) {
  let permissionState = 'default';

  async function ensurePermission() {
    try {
      const result = await LocalNotifications.checkPermissions();
      if (result.display === 'granted') {
        permissionState = 'granted';
        return 'granted';
      }
      const req = await LocalNotifications.requestPermissions();
      permissionState = req.display === 'granted' ? 'granted' : 'denied';
      return permissionState;
    } catch (_) {
      permissionState = 'denied';
      return 'denied';
    }
  }

  function ShtootNotification(_title, _options) {
    // No-op on Android: native ShtootMessagingService is the sole notification
    // source (it knows the current space and suppresses correctly). Leaving the
    // shim in place — including permission machinery below — so peh's existing
    // `new Notification(...)` calls don't throw.
  }

  Object.defineProperty(ShtootNotification, 'permission', {
    get() { return permissionState; },
  });

  ShtootNotification.requestPermission = function (cb) {
    const p = ensurePermission();
    if (typeof cb === 'function') p.then(cb);
    return p;
  };

  // Kick off the initial permission check so Notification.permission reports
  // something useful by the time shtoot-peh.js queries it.
  ensurePermission();

  window.Notification = ShtootNotification;
}
