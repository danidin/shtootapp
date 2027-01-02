package net.shtoot.app.fcm;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import net.shtoot.app.MainActivity;
import net.shtoot.app.R;
import net.shtoot.app.bridgeplugin.ShtootBridgePlugin;
import net.shtoot.app.cryptoplugin.CryptoStore;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

public class ShtootMessagingService extends FirebaseMessagingService {
    private static final String TAG = "ShtootFCM";
    public static final String CHANNEL_ID = "shtoot-messages";
    private static final String PREF_FILE = "shtoot-fcm";
    private static final String PREF_LAST_TOKEN = "last-token";

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> data = message.getData();
        if (data == null || data.isEmpty()) return;
        // A shtoot, or an invite to play the missile game (see GAME.md).
        boolean game = "game".equals(data.get("type"));
        if (!game && !"shtoot".equals(data.get("type"))) return;

        String space = data.get("space");
        if (MainActivity.isForeground && spacesMatch(space, ShtootBridgePlugin.readCurrentSpace(this))) {
            // The user is looking at this exact space; the WebSocket-driven UI
            // already shows the message. Other-space messages still notify.
            return;
        }

        String senderID = data.get("senderID");
        String targetUser = data.get("targetUser");
        String payload = data.get("payload");
        String shtootId = data.get("shtootId");

        // A reaction to one of this user's shtoots has no text to decrypt (see REACTIONS.md).
        String reaction = data.get("reaction");
        String body = game ? "wants to play 🚀"
                : reaction != null && !reaction.isEmpty()
                ? "reacted " + reaction
                : resolveBody(targetUser, payload, "1".equals(data.get("hasMedia")));
        int notificationId = notificationId(space);

        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (shtootId != null) intent.putExtra("shtootId", shtootId);
        if (space != null) intent.putExtra("space", space);

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(this, notificationId, intent, piFlags);

        // One notification per space: each new message is added to the space's
        // conversation, read back from the notification already showing (none
        // after it was tapped, dismissed or the space opened in the app).
        NotificationCompat.MessagingStyle style = activeStyle(notificationId);
        if (style == null) {
            style = new NotificationCompat.MessagingStyle(
                    new Person.Builder().setName("You").setKey(targetUser != null ? targetUser : "me").build());
        }
        List<String> others = otherMembers(space, targetUser);
        if (others.size() > 1) {
            style.setGroupConversation(true);
            style.setConversationTitle(TextUtils.join(", ", others));
        }
        String sender = senderID != null ? senderID : "Shtoot";
        style.addMessage(body, System.currentTimeMillis(),
                new Person.Builder().setName(sender).setKey(sender).build());

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setStyle(style)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pendingIntent);

        try {
            NotificationManagerCompat.from(this).notify(notificationId, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "POST_NOTIFICATIONS not granted", e);
        }
    }

    private static int notificationId(String space) {
        return (space == null ? "" : space).hashCode();
    }

    // The conversation in the space's notification, if one is showing.
    private NotificationCompat.MessagingStyle activeStyle(int notificationId) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return null;
        for (StatusBarNotification sbn : nm.getActiveNotifications()) {
            if (sbn.getId() == notificationId) {
                return NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(sbn.getNotification());
            }
        }
        return null;
    }

    private static List<String> otherMembers(String space, String me) {
        List<String> others = new ArrayList<>();
        if (space == null) return others;
        for (String m : space.split(",")) {
            String member = m.trim();
            if (!member.isEmpty() && !member.equals(me)) others.add(member);
        }
        return others;
    }

    // Called when the user is looking at the space in the app: its messages are on screen.
    public static void cancelSpace(Context ctx, String space) {
        NotificationManagerCompat.from(ctx).cancel(notificationId(space));
    }

    private static final String PHOTO = "📷 Photo";
    // An envelope from a newer app: an e2e version this one doesn't know (as in shtoot-peh.js).
    private static final String OUTDATED = "🔒 Update Shtoot to read this";

    private String resolveBody(String targetUser, String payload, boolean hasMedia) {
        if (payload == null || payload.isEmpty()) return hasMedia ? PHOTO : "New message";
        JSONObject envelope = null;
        if (payload.startsWith("{")) {
            try { envelope = new JSONObject(payload); } catch (Exception ignored) {}
        }
        if (envelope == null || !envelope.has("e2e")) return payload;
        String version = envelope.opt("e2e").toString();
        if (!"1".equals(version) && !"2".equals(version)) return OUTDATED;
        if (targetUser == null) return "New encrypted message";
        try {
            CryptoStore store = new CryptoStore(this);
            if (!store.hasKey(targetUser)) return "New encrypted message";
            String text = store.decryptEnvelope(targetUser, payload);
            // With a photo the decrypted text is {t, mk, miv}: show t, never the photo's key.
            if (hasMedia) text = new JSONObject(text).optString("t", "");
            return text.isEmpty() && hasMedia ? PHOTO : text;
        } catch (Exception e) {
            Log.w(TAG, "FCM decrypt failed for " + targetUser, e);
            return "New encrypted message";
        }
    }

    @Override
    public void onNewToken(String token) {
        Log.i(TAG, "FCM token refreshed");
        SharedPreferences prefs = getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE);
        prefs.edit().putString(PREF_LAST_TOKEN, token).apply();
        // The WebView side reads this via @capacitor/push-notifications' registration
        // event on next launch; the explicit broadcast isn't needed because the plugin
        // also delivers token refresh events through its own pipeline.
    }

    public static String readLastToken(Context ctx) {
        return ctx.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE)
                .getString(PREF_LAST_TOKEN, null);
    }

    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Messages", NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("New shtoots delivered while the app is in the background");
        nm.createNotificationChannel(channel);
    }

    private static boolean spacesMatch(String fcmSpace, String currentSpace) {
        String a = fcmSpace == null ? "" : fcmSpace;
        String b = currentSpace == null ? "" : currentSpace;
        return a.equals(b);
    }
}
