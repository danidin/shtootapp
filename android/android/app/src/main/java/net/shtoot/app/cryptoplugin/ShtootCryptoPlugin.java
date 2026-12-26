package net.shtoot.app.cryptoplugin;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ShtootCrypto")
public class ShtootCryptoPlugin extends Plugin {

    private volatile CryptoStore storeInstance;

    private CryptoStore store() throws Exception {
        CryptoStore s = storeInstance;
        if (s != null) return s;
        synchronized (this) {
            if (storeInstance == null) {
                storeInstance = new CryptoStore(getContext());
            }
            return storeInstance;
        }
    }

    private static String requireUserID(PluginCall call) {
        String id = call.getString("userID");
        if (id == null || id.isEmpty()) {
            call.reject("userID required");
            return null;
        }
        return id;
    }

    @PluginMethod
    public void hasKey(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        try {
            CryptoStore s = store();
            JSObject res = new JSObject();
            boolean has = s.hasKey(userId);
            res.put("has", has);
            if (has) res.put("publicKeyB64", s.getPublicKeyB64(userId));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("hasKey failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void createKey(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        try {
            String pub = store().createKey(userId);
            JSObject res = new JSObject();
            res.put("publicKeyB64", pub);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("createKey failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void ensureDeviceKey(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        Double maxAge = call.getDouble("maxAge");
        if (maxAge == null) {
            call.reject("maxAge required");
            return;
        }
        try {
            CryptoStore.DeviceKey key = store().ensureDeviceKey(userId, maxAge.longValue());
            JSObject res = new JSObject();
            res.put("device", key.device);
            res.put("publicKeyB64", key.publicKeyB64);
            res.put("at", key.at);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("ensureDeviceKey failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void historyKey(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        try {
            JSObject res = new JSObject();
            res.put("key", store().historyKey(userId));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("historyKey failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void retiringDeviceKeys(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        Double grace = call.getDouble("grace");
        if (grace == null) {
            call.reject("grace required");
            return;
        }
        try {
            JSObject res = new JSObject();
            res.put("publicKeys", new JSArray(store().retiringDeviceKeys(userId, grace.longValue())));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("retiringDeviceKeys failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void dropDeviceKeys(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        JSArray keys = call.getArray("publicKeys");
        if (keys == null) {
            call.reject("publicKeys required");
            return;
        }
        try {
            store().dropDeviceKeys(userId, keys.<String>toList());
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("dropDeviceKeys failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void clearKey(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        try {
            store().clearKey(userId);
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("clearKey failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void decryptEnvelope(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        String env = call.getString("envelope");
        if (env == null) { call.reject("envelope required"); return; }
        try {
            String plain = store().decryptEnvelope(userId, env);
            JSObject res = new JSObject();
            res.put("plaintext", plain);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("decryptEnvelope failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void encryptForRecipients(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        String plaintext = call.getString("plaintext");
        String recipientPubB64 = call.getString("recipientPubB64");
        String senderPubB64 = call.getString("senderPubB64");
        if (plaintext == null || recipientPubB64 == null) {
            call.reject("plaintext and recipientPubB64 required");
            return;
        }
        try {
            String envelope = store().encryptForRecipients(plaintext, recipientPubB64, senderPubB64);
            JSObject res = new JSObject();
            res.put("envelope", envelope);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("encryptForRecipients failed: " + e.getMessage(), e);
        }
    }

    // Signs a shtoot's signed text (see peh/identity.js) with the stored key.
    @PluginMethod
    public void sign(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        String data = call.getString("data");
        if (data == null) { call.reject("data required"); return; }
        try {
            JSObject res = new JSObject();
            res.put("signature", store().sign(userId, data));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("sign failed: " + e.getMessage(), e);
        }
    }

    // The code that protects the export is made in JavaScript (peh/identity.js), and
    // passed here already normalized.
    @PluginMethod
    public void exportBundle(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        String pin = call.getString("pin");
        if (pin == null || pin.isEmpty()) { call.reject("pin required"); return; }
        try {
            JSObject res = new JSObject();
            res.put("blob", store().exportBundle(userId, pin));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("exportBundle failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void importBundle(PluginCall call) {
        String userId = requireUserID(call);
        if (userId == null) return;
        String blob = call.getString("blob");
        String pin = call.getString("pin");
        if (blob == null || pin == null) { call.reject("blob and pin required"); return; }
        try {
            String pub = store().importBundle(userId, blob, pin);
            JSObject res = new JSObject();
            res.put("publicKeyB64", pub);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("importBundle failed: " + e.getMessage(), e);
        }
    }
}
