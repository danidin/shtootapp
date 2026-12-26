package net.shtoot.app.cryptoplugin;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.List;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.OAEPParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.PSource;
import javax.crypto.spec.SecretKeySpec;

/**
 * Shared helper around EncryptedSharedPreferences for the Shtoot E2E private key.
 * Used by both ShtootCryptoPlugin (WebView side) and ShtootMessagingService (FCM side).
 */
public class CryptoStore {
    private static final String PREF_FILE = "shtoot-crypto";
    private static final String OAEP_TRANSFORM = "RSA/ECB/OAEPPadding";
    private static final String AES_TRANSFORM = "AES/GCM/NoPadding";
    private static final int AES_TAG_BITS = 128;
    private static final int PBKDF2_ITERATIONS = 600_000;

    private final SharedPreferences prefs;

    public CryptoStore(Context context) throws Exception {
        MasterKey masterKey = new MasterKey.Builder(context.getApplicationContext())
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build();
        this.prefs = EncryptedSharedPreferences.create(
                context.getApplicationContext(),
                PREF_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        );
    }

    private static String privKey(String userId) { return "key-" + userId + "-priv"; }
    private static String pubKey(String userId) { return "key-" + userId + "-pub"; }

    public boolean hasKey(String userId) {
        return prefs.contains(privKey(userId)) && prefs.contains(pubKey(userId));
    }

    public String getPublicKeyB64(String userId) {
        return prefs.getString(pubKey(userId), null);
    }

    public String createKey(String userId) throws Exception {
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(2048);
        KeyPair pair = gen.generateKeyPair();
        byte[] pkcs8 = pair.getPrivate().getEncoded();
        byte[] spki = pair.getPublic().getEncoded();
        String pubB64 = Base64.encodeToString(spki, Base64.NO_WRAP);
        prefs.edit()
                .putString(privKey(userId), Base64.encodeToString(pkcs8, Base64.NO_WRAP))
                .putString(pubKey(userId), pubB64)
                .apply();
        return pubB64;
    }

    private static String deviceId(String userId) { return "device-" + userId + "-id"; }
    private static String devicePriv(String userId) { return "device-" + userId + "-priv"; }
    private static String devicePub(String userId) { return "device-" + userId + "-pub"; }
    private static String deviceAt(String userId) { return "device-" + userId + "-at"; }
    // Replaced device keys not deleted yet: a JSON array of { priv, pub, replacedAt }.
    private static String devicePrevious(String userId) { return "device-" + userId + "-previous"; }

    private JSONArray previousDeviceKeys(String userId) {
        try {
            return new JSONArray(prefs.getString(devicePrevious(userId), "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    /** This device's own encryption key (see FORWARD.md): its ID, public key and time. */
    public static final class DeviceKey {
        public final String device;
        public final String publicKeyB64;
        public final long at;
        DeviceKey(String device, String publicKeyB64, long at) {
            this.device = device;
            this.publicKeyB64 = publicKeyB64;
            this.at = at;
        }
    }

    /**
     * This device's own encryption key, made here and never exported, unlike the
     * identity key. Made if there's none; replaced if older than maxAgeMs, the old one
     * kept as previous until dropDeviceKeys deletes it. Synchronized so two calls at
     * once don't make two keys.
     */
    public synchronized DeviceKey ensureDeviceKey(String userId, long maxAgeMs) throws Exception {
        long now = System.currentTimeMillis();
        String device = prefs.getString(deviceId(userId), null);
        String pub = prefs.getString(devicePub(userId), null);
        String priv = prefs.getString(devicePriv(userId), null);
        long at = prefs.getLong(deviceAt(userId), 0);
        boolean exists = device != null && pub != null && priv != null;
        if (exists && now - at <= maxAgeMs) return new DeviceKey(device, pub, at);

        SharedPreferences.Editor edit = prefs.edit();
        if (exists) {
            JSONArray previous = previousDeviceKeys(userId);
            previous.put(new JSONObject().put("priv", priv).put("pub", pub).put("replacedAt", now));
            edit.putString(devicePrevious(userId), previous.toString());
        } else {
            byte[] id = new byte[16];
            new SecureRandom().nextBytes(id);
            device = Base64.encodeToString(id, Base64.NO_WRAP);
            edit.putString(deviceId(userId), device);
        }
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(2048);
        KeyPair pair = gen.generateKeyPair();
        pub = Base64.encodeToString(pair.getPublic().getEncoded(), Base64.NO_WRAP);
        edit.putString(devicePriv(userId), Base64.encodeToString(pair.getPrivate().getEncoded(), Base64.NO_WRAP))
                .putString(devicePub(userId), pub)
                .putLong(deviceAt(userId), now)
                .commit();
        return new DeviceKey(device, pub, now);
    }

    /** The public keys of replaced device keys whose grace period is over. */
    public synchronized List<String> retiringDeviceKeys(String userId, long graceMs) throws Exception {
        long now = System.currentTimeMillis();
        JSONArray previous = previousDeviceKeys(userId);
        List<String> out = new ArrayList<>();
        for (int i = 0; i < previous.length(); i++) {
            JSONObject p = previous.getJSONObject(i);
            if (now - p.getLong("replacedAt") > graceMs) out.add(p.getString("pub"));
        }
        return out;
    }

    /** Deletes those replaced device keys: what was sent to them can't be opened again. */
    public synchronized void dropDeviceKeys(String userId, List<String> publicKeys) throws Exception {
        JSONArray previous = previousDeviceKeys(userId);
        JSONArray kept = new JSONArray();
        for (int i = 0; i < previous.length(); i++) {
            JSONObject p = previous.getJSONObject(i);
            if (!publicKeys.contains(p.getString("pub"))) kept.put(p);
        }
        prefs.edit().putString(devicePrevious(userId), kept.toString()).commit();
    }

    private static String historyPref(String userId) { return "history-" + userId + "-key"; }

    /** The AES-256 key for the WebView's history store (see peh/history.js), base64. Made if there's none. */
    public synchronized String historyKey(String userId) {
        String key = prefs.getString(historyPref(userId), null);
        if (key == null) {
            byte[] raw = new byte[32];
            new SecureRandom().nextBytes(raw);
            key = Base64.encodeToString(raw, Base64.NO_WRAP);
            prefs.edit().putString(historyPref(userId), key).commit();
        }
        return key;
    }

    public void clearKey(String userId) {
        prefs.edit().remove(privKey(userId)).remove(pubKey(userId)).apply();
    }

    private PrivateKey loadPrivateKey(String userId) throws Exception {
        String b64 = prefs.getString(privKey(userId), null);
        if (b64 == null) throw new IllegalStateException("No private key for " + userId);
        byte[] pkcs8 = Base64.decode(b64, Base64.NO_WRAP);
        KeyFactory kf = KeyFactory.getInstance("RSA");
        return kf.generatePrivate(new PKCS8EncodedKeySpec(pkcs8));
    }

    private static PublicKey loadPublicKey(String spkiB64) throws Exception {
        byte[] spki = Base64.decode(spkiB64, Base64.NO_WRAP);
        KeyFactory kf = KeyFactory.getInstance("RSA");
        return kf.generatePublic(new X509EncodedKeySpec(spki));
    }

    private static OAEPParameterSpec oaepSha256() {
        return new OAEPParameterSpec(
                "SHA-256", "MGF1",
                MGF1ParameterSpec.SHA256,
                PSource.PSpecified.DEFAULT
        );
    }

    private byte[] rsaDecrypt(PrivateKey key, byte[] ct) throws Exception {
        Cipher c = Cipher.getInstance(OAEP_TRANSFORM);
        c.init(Cipher.DECRYPT_MODE, key, oaepSha256());
        return c.doFinal(ct);
    }

    private byte[] rsaEncrypt(PublicKey key, byte[] pt) throws Exception {
        Cipher c = Cipher.getInstance(OAEP_TRANSFORM);
        c.init(Cipher.ENCRYPT_MODE, key, oaepSha256());
        return c.doFinal(pt);
    }

    /** A device key's ID, as in peh/envelope.js: the first 9 bytes of SHA-256 of its spki, base64. */
    static String keyIdOf(String spkiB64) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(Base64.decode(spkiB64, Base64.NO_WRAP));
        return Base64.encodeToString(java.util.Arrays.copyOf(hash, 9), Base64.NO_WRAP);
    }

    private static PrivateKey privateKeyFrom(String pkcs8B64) throws Exception {
        return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Base64.decode(pkcs8B64, Base64.NO_WRAP)));
    }

    /** This device's keys, current then previous, as { priv, pub } in base64. */
    private synchronized List<String[]> deviceKeyPairs(String userId) throws Exception {
        List<String[]> pairs = new ArrayList<>();
        String priv = prefs.getString(devicePriv(userId), null);
        String pub = prefs.getString(devicePub(userId), null);
        if (priv != null && pub != null) pairs.add(new String[] { priv, pub });
        JSONArray previous = previousDeviceKeys(userId);
        for (int i = 0; i < previous.length(); i++) {
            JSONObject p = previous.getJSONObject(i);
            pairs.add(new String[] { p.getString("priv"), p.getString("pub") });
        }
        if (pairs.isEmpty()) throw new IllegalStateException("No device key for " + userId);
        return pairs;
    }

    /**
     * Decrypts an envelope JSON. Version 1, { e2e:1, key, senderKey?, iv, ct }, opens
     * with the identity key: the recipient's wrap first, then the senderKey (so the
     * sender's own messages are also readable on their own device). Version 2,
     * { e2e:2, iv, ct, keys: { keyId: wrap } }, opens with this device's key (see
     * FORWARD.md).
     */
    public String decryptEnvelope(String userId, String envelopeJson) throws Exception {
        JSONObject env = new JSONObject(envelopeJson);
        byte[] rawAes = null;
        if (env.optInt("e2e") == 2) {
            // This device's current key, then any previous one not deleted yet.
            JSONObject keys = env.optJSONObject("keys");
            for (String[] pair : keys == null ? new ArrayList<String[]>() : deviceKeyPairs(userId)) {
                String wrap = keys.optString(keyIdOf(pair[1]), null);
                if (wrap == null) continue;
                try {
                    rawAes = rsaDecrypt(privateKeyFrom(pair[0]), Base64.decode(wrap, Base64.NO_WRAP));
                    break;
                } catch (Exception ignored) {}
            }
        } else {
            PrivateKey priv = loadPrivateKey(userId);
            String[] candidates = new String[] {
                    env.optString("key", null),
                    env.optString("senderKey", null),
            };
            for (String b64 : candidates) {
                if (b64 == null) continue;
                try {
                    rawAes = rsaDecrypt(priv, Base64.decode(b64, Base64.NO_WRAP));
                    break;
                } catch (Exception ignored) {}
            }
        }
        if (rawAes == null) throw new IllegalStateException("Could not unwrap AES key");

        byte[] iv = Base64.decode(env.getString("iv"), Base64.NO_WRAP);
        byte[] ct = Base64.decode(env.getString("ct"), Base64.NO_WRAP);
        Cipher aes = Cipher.getInstance(AES_TRANSFORM);
        aes.init(Cipher.DECRYPT_MODE, new SecretKeySpec(rawAes, "AES"), new GCMParameterSpec(AES_TAG_BITS, iv));
        return new String(aes.doFinal(ct), StandardCharsets.UTF_8);
    }

    /**
     * Mirrors peh/crypto.js encryptForSpace — generates a random AES-256 key, AES-GCM-
     * encrypts the plaintext, then RSA-OAEP-wraps the AES key for each recipient public
     * key. Returns a JSON envelope string.
     */
    public String encryptForRecipients(String plaintext, String recipientPubB64, String senderPubB64) throws Exception {
        SecureRandom rng = new SecureRandom();

        KeyGenerator kg = KeyGenerator.getInstance("AES");
        kg.init(256, rng);
        SecretKey aesKey = kg.generateKey();

        byte[] iv = new byte[12];
        rng.nextBytes(iv);

        Cipher aes = Cipher.getInstance(AES_TRANSFORM);
        aes.init(Cipher.ENCRYPT_MODE, aesKey, new GCMParameterSpec(AES_TAG_BITS, iv));
        byte[] ct = aes.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));

        PublicKey recipientPub = loadPublicKey(recipientPubB64);
        byte[] wrappedForRecipient = rsaEncrypt(recipientPub, aesKey.getEncoded());

        JSONObject env = new JSONObject();
        env.put("e2e", 1);
        env.put("key", Base64.encodeToString(wrappedForRecipient, Base64.NO_WRAP));
        if (senderPubB64 != null) {
            PublicKey senderPub = loadPublicKey(senderPubB64);
            byte[] wrappedForSender = rsaEncrypt(senderPub, aesKey.getEncoded());
            env.put("senderKey", Base64.encodeToString(wrappedForSender, Base64.NO_WRAP));
        }
        env.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP));
        env.put("ct", Base64.encodeToString(ct, Base64.NO_WRAP));
        return env.toString();
    }

    private static SecretKey derivePinKey(String pin, byte[] salt) throws Exception {
        SecretKeyFactory f = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
        PBEKeySpec spec = new PBEKeySpec(pin.toCharArray(), salt, PBKDF2_ITERATIONS, 256);
        return new SecretKeySpec(f.generateSecret(spec).getEncoded(), "AES");
    }

    /**
     * Signs a shtoot with the stored RSA key, using RSA-PSS (see IDENTITY.md). Conscrypt's
     * SHA256withRSA/PSS uses MGF1 with SHA-256 and a 32-byte salt, as peh/identity.js
     * does; the WebView checks each signature before sending it.
     */
    public String sign(String userId, String data) throws Exception {
        Signature s = Signature.getInstance("SHA256withRSA/PSS");
        s.initSign(loadPrivateKey(userId));
        s.update(data.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(s.sign(), Base64.NO_WRAP);
    }

    /**
     * Mirrors peh/crypto.js exportKeyBundle — exports PKCS8 private key encrypted with
     * a PBKDF2-derived key from the export code, which the WebView makes. Returns the blob.
     */
    public String exportBundle(String userId, String pin) throws Exception {
        String privB64 = prefs.getString(privKey(userId), null);
        String pubB64 = prefs.getString(pubKey(userId), null);
        if (privB64 == null || pubB64 == null) throw new IllegalStateException("No key to export for " + userId);

        SecureRandom rng = new SecureRandom();
        byte[] salt = new byte[16];
        rng.nextBytes(salt);
        byte[] iv = new byte[12];
        rng.nextBytes(iv);

        SecretKey pinKey = derivePinKey(pin, salt);

        byte[] pkcs8 = Base64.decode(privB64, Base64.NO_WRAP);
        Cipher c = Cipher.getInstance(AES_TRANSFORM);
        c.init(Cipher.ENCRYPT_MODE, pinKey, new GCMParameterSpec(AES_TAG_BITS, iv));
        byte[] ct = c.doFinal(pkcs8);

        JSONObject bundle = new JSONObject();
        bundle.put("salt", Base64.encodeToString(salt, Base64.NO_WRAP));
        bundle.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP));
        bundle.put("ct", Base64.encodeToString(ct, Base64.NO_WRAP));
        bundle.put("pub", pubB64);

        return Base64.encodeToString(bundle.toString().getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    public String importBundle(String userId, String blob, String pin) throws Exception {
        byte[] bundleBytes = Base64.decode(blob, Base64.NO_WRAP);
        JSONObject bundle = new JSONObject(new String(bundleBytes, StandardCharsets.UTF_8));
        byte[] salt = Base64.decode(bundle.getString("salt"), Base64.NO_WRAP);
        byte[] iv = Base64.decode(bundle.getString("iv"), Base64.NO_WRAP);
        byte[] ct = Base64.decode(bundle.getString("ct"), Base64.NO_WRAP);
        String pubB64 = bundle.getString("pub");

        SecretKey pinKey = derivePinKey(pin, salt);
        Cipher c = Cipher.getInstance(AES_TRANSFORM);
        c.init(Cipher.DECRYPT_MODE, pinKey, new GCMParameterSpec(AES_TAG_BITS, iv));
        byte[] pkcs8 = c.doFinal(ct);

        // Sanity-check that the decoded bytes parse as an RSA private key before we persist.
        KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(pkcs8));

        prefs.edit()
                .putString(privKey(userId), Base64.encodeToString(pkcs8, Base64.NO_WRAP))
                .putString(pubKey(userId), pubB64)
                .apply();
        return pubB64;
    }

    // Used to keep an unused import quiet for some toolchains.
    @SuppressWarnings("unused")
    private static byte[] sha256(byte[] in) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(in);
    }

    @SuppressWarnings("unused")
    private static JSONArray emptyArray() { return new JSONArray(); }
}
