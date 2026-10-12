package com.cany38.turkify;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final String PREFS = "turkify_ui";
    private static final String KEY_ASKED_NOTIFICATIONS = "asked_post_notifications";

    private ActivityResultLauncher<String> notificationPermission;
    private boolean mediaReceiverRegistered;
    private final BroadcastReceiver mediaCommandReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String command = TurkifyPlaybackContract.cleanCommand(
                    intent == null ? null : intent.getStringExtra(TurkifyPlaybackContract.EXTRA_COMMAND));
            if (command == null) return;
            long positionMs = intent == null
                    ? -1L
                    : intent.getLongExtra(TurkifyPlaybackService.EXTRA_POSITION_MS, -1L);
            if (TurkifyPlaybackContract.COMMAND_SEEK.equals(command) && positionMs < 0L) return;
            runOnUiThread(() -> {
                if (getBridge() == null || getBridge().getWebView() == null) {
                    return;
                }
                String detail = "{detail:{action:'" + command + "'";
                if (TurkifyPlaybackContract.COMMAND_SEEK.equals(command)) {
                    detail += ",seconds:" + (positionMs / 1000.0);
                }
                detail += "}}));";
                String script = "window.dispatchEvent(new CustomEvent('turkify-native-media-action',"
                        + detail;
                getBridge().getWebView().evaluateJavascript(script, null);
            });
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TurkifyPlugin.class);
        notificationPermission = registerForActivityResult(
                new ActivityResultContracts.RequestPermission(), granted -> {
                    // Granted or not, playback continues; without it the status
                    // notification simply stays hidden on Android 13+.
                });
        super.onCreate(savedInstanceState);
        if (getBridge() != null) {
            // Pipes `/api/stream` natively so search hits play without downloading.
            getBridge().setWebViewClient(new TurkifyWebViewClient(getBridge()));
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setRendererPriorityPolicy(
                    android.webkit.WebView.RENDERER_PRIORITY_IMPORTANT,
                    false);
        }
        ContextCompat.registerReceiver(
                this,
                mediaCommandReceiver,
                new IntentFilter(TurkifyPlaybackContract.BROADCAST_COMMAND),
                ContextCompat.RECEIVER_NOT_EXPORTED);
        mediaReceiverRegistered = true;
    }

    @Override
    public void onDestroy() {
        if (mediaReceiverRegistered) {
            unregisterReceiver(mediaCommandReceiver);
            mediaReceiverRegistered = false;
        }
        super.onDestroy();
    }

    /**
     * Asks once for the status-notification permission (Android 13+); the
     * playback service runs either way, only its notification may stay hidden.
     */
    void ensurePlaybackNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_ASKED_NOTIFICATIONS, false)) return;
        prefs.edit().putBoolean(KEY_ASKED_NOTIFICATIONS, true).apply();
        try {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS);
        } catch (Exception ignored) {
            // Registry not ready; playback is unaffected.
        }
    }
}
