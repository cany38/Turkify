package com.cany38.turkify;

import android.webkit.JavascriptInterface;

import org.json.JSONObject;

/** Small synchronous bridge the plain loader uses before the encrypted UI is served. */
public final class TurkifyUiBridge {
    private final MainActivity activity;

    TurkifyUiBridge(MainActivity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public String status() {
        return TurkifyUiVault.status(activity);
    }

    @JavascriptInterface
    public String unlock(String keyBase64) {
        try {
            String path = TurkifyUiVault.unlock(activity, keyBase64);
            activity.runOnUiThread(() -> {
                if (activity.getBridge() != null) activity.getBridge().setServerBasePath(path);
            });
            return new JSONObject().put("ok", true).toString();
        } catch (TurkifyUiVault.WrongPassword error) {
            return error("Şifre yanlış.");
        } catch (Exception error) {
            return error(error.getMessage() == null ? "Arayüz açılamadı." : error.getMessage());
        }
    }

    private static String error(String message) {
        try {
            return new JSONObject().put("error", message).toString();
        } catch (Exception ignored) {
            return "{\"error\":\"Arayüz açılamadı.\"}";
        }
    }
}
