package com.cany38.turkify;

import android.Manifest;
import android.app.PictureInPictureParams;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowManager;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.ServerPath;

public class MainActivity extends BridgeActivity {
    private static final String PREFS = "turkify_ui";
    private static final String KEY_ASKED_NOTIFICATIONS = "asked_post_notifications";

    private ActivityResultLauncher<String> notificationPermission;
    private boolean mediaReceiverRegistered;
    private boolean noisyReceiverRegistered;
    private boolean videoFullscreen = false;
    private boolean pipPrepared = false;
    private Boolean lastImeVisible = null;
    private ViewTreeObserver.OnGlobalLayoutListener imeLayoutListener;
    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                runOnUiThread(() -> {
                    if (getBridge() == null || getBridge().getWebView() == null) return;
                    String script = "window.dispatchEvent(new CustomEvent('turkify-native-media-action',{detail:{action:'pause'}}));";
                    getBridge().getWebView().evaluateJavascript(script, null);
                });
            }
        }
    };
    private final OnBackPressedCallback webBack = new OnBackPressedCallback(true) {
        @Override
        public void handleOnBackPressed() {
            if (getBridge() == null || getBridge().getWebView() == null) {
                moveTaskToBack(true);
                return;
            }
            getBridge().getWebView().evaluateJavascript(
                    "(window.__turkifyBack && window.__turkifyBack()) === true",
                    value -> {
                        if (TurkifyBackNavigation.handledResult(value)) return;
                        // Menus, sheets and the full-screen page are closed by
                        // the page itself. A shrunk-but-expanded touch video has
                        // no page level, so the native video event closes it.
                        if (videoBack.isEnabled()) {
                            getBridge().getWebView().evaluateJavascript(
                                    "window.dispatchEvent(new Event('turkify-video-back'));", null);
                            return;
                        }
                        moveTaskToBack(true);
                    });
        }
    };
    // State only: webBack consults this before leaving the activity, so a back
    // press inside an expanded touch video shrinks the picture first.
    private final OnBackPressedCallback videoBack = new OnBackPressedCallback(false) {
        @Override
        public void handleOnBackPressed() {
            if (getBridge() == null || getBridge().getWebView() == null) return;
            getBridge().getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('turkify-video-back'));", null);
        }
    };
    private void handleMediaIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        String command = TurkifyPlaybackContract.commandForServiceAction(action);
        if (command == null && intent.hasExtra(TurkifyPlaybackContract.EXTRA_COMMAND)) {
            command = TurkifyPlaybackContract.cleanCommand(intent.getStringExtra(TurkifyPlaybackContract.EXTRA_COMMAND));
        }
        if (command == null && intent.hasExtra(TurkifyPlaybackContract.EXTRA_ACTION)) {
            command = TurkifyPlaybackContract.cleanCommand(intent.getStringExtra(TurkifyPlaybackContract.EXTRA_ACTION));
        }
        if (command == null && intent.hasExtra("action")) {
            command = TurkifyPlaybackContract.cleanCommand(intent.getStringExtra("action"));
        }
        if (command == null) return;

        long positionMs = intent.getLongExtra(TurkifyPlaybackService.EXTRA_POSITION_MS, -1L);
        double seconds = intent.getDoubleExtra(TurkifyPlaybackContract.EXTRA_POSITION_SECONDS, -1d);
        if (seconds < 0 && positionMs >= 0) {
            seconds = positionMs / 1000.0;
        }

        final String finalCommand = command;
        final double finalSeconds = seconds;
        runOnUiThread(() -> {
            if (getBridge() == null || getBridge().getWebView() == null) return;
            String detail = "{detail:{action:'" + finalCommand + "'";
            if (TurkifyPlaybackContract.COMMAND_SEEK.equals(finalCommand) || finalSeconds >= 0) {
                detail += ",seconds:" + finalSeconds;
            }
            detail += "}}));";
            String script = "window.dispatchEvent(new CustomEvent('turkify-native-media-action'," + detail;
            getBridge().getWebView().evaluateJavascript(script, null);
        });
    }

    private final BroadcastReceiver mediaCommandReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            handleMediaIntent(intent);
        }
    };

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleMediaIntent(intent);
    }

    @Override
    protected void load() {
        String uiPath = TurkifyUiVault.unlockedPath(this);
        if (uiPath != null) {
            bridgeBuilder.setServerPath(new ServerPath(ServerPath.PathType.BASE_PATH, uiPath));
        }
        View webView = findViewById(com.getcapacitor.android.R.id.webview);
        if (webView instanceof WebView) {
            ((WebView) webView).addJavascriptInterface(new TurkifyUiBridge(this), "__turkifyUiNative");
        }
        super.load();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TurkifyPlugin.class);
        notificationPermission = registerForActivityResult(
                new ActivityResultContracts.RequestPermission(), granted -> {
                    // Granted or not, playback continues; without it the status
                    // notification simply stays hidden on Android 13+.
                });
        super.onCreate(savedInstanceState);
        getOnBackPressedDispatcher().addCallback(this, webBack);
        if (getBridge() != null) {
            // Pipes `/api/stream` natively so search hits play without downloading.
            getBridge().setWebViewClient(new TurkifyWebViewClient(getBridge()));
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setRendererPriorityPolicy(
                    android.webkit.WebView.RENDERER_PRIORITY_IMPORTANT,
                    false);
            getBridge().getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
        }
        ContextCompat.registerReceiver(
                this,
                mediaCommandReceiver,
                new IntentFilter(TurkifyPlaybackContract.BROADCAST_COMMAND),
                ContextCompat.RECEIVER_NOT_EXPORTED);
        mediaReceiverRegistered = true;
        ContextCompat.registerReceiver(
                this,
                noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_EXPORTED);
        noisyReceiverRegistered = true;
        attachImeListener();
        handleMediaIntent(getIntent());
    }

    private void attachImeListener() {
        final View decor = getWindow().getDecorView();
        imeLayoutListener = () -> {
            WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(decor);
            if (insets == null) return;
            boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime());
            if (Boolean.valueOf(imeVisible).equals(lastImeVisible)) return;
            lastImeVisible = imeVisible;
            if (getBridge() != null && getBridge().getWebView() != null) {
                String js = "window.__turkifyImeVisible=" + imeVisible
                        + ";window.dispatchEvent(new CustomEvent('turkify-ime',{detail:{visible:"
                        + imeVisible + "}}));";
                getBridge().getWebView().evaluateJavascript(js, null);
            }
        };
        decor.getViewTreeObserver().addOnGlobalLayoutListener(imeLayoutListener);
    }

    @Override
    public void onDestroy() {
        if (imeLayoutListener != null) {
            getWindow().getDecorView().getViewTreeObserver().removeOnGlobalLayoutListener(imeLayoutListener);
            imeLayoutListener = null;
        }
        if (noisyReceiverRegistered) {
            unregisterReceiver(noisyReceiver);
            noisyReceiverRegistered = false;
        }
        if (mediaReceiverRegistered) {
            unregisterReceiver(mediaCommandReceiver);
            mediaReceiverRegistered = false;
        }
        super.onDestroy();
    }

    private boolean wasInPip = false;
    private boolean pipArmed = false;

    /** The page says a video is on screen, so leaving the app can float it. */
    void setPipArmed(boolean armed) {
        runOnUiThread(() -> {
            pipArmed = armed;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
            try {
                setPictureInPictureParams(pipParams());
            } catch (IllegalArgumentException | IllegalStateException ignored) {
                // The app simply stays unarmed; nothing floats on leaving.
            }
        });
    }

    /**
     * The size of the picture on the page. Fullscreen turns the screen and
     * hides the system bars; any size above the corner window takes the back
     * key, so it shrinks the picture instead of leaving the app.
     */
    void setVideoMode(String mode, boolean landscape) {
        runOnUiThread(() -> {
            boolean fullscreen = "fullscreen".equals(mode);
            videoBack.setEnabled(fullscreen || "expanded".equals(mode));
            if (fullscreen == videoFullscreen) return;
            videoFullscreen = fullscreen;
            setRequestedOrientation(fullscreen && landscape
                    ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            // A muted picture does not keep the screen awake by itself.
            if (fullscreen) {
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
            applySystemBars();
        });
    }

    private void applySystemBars() {
        WindowInsetsControllerCompat bars =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (videoFullscreen) {
            bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            bars.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            bars.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Some phones bring the bars back after a dialog or the recents screen.
        if (hasFocus && videoFullscreen) applySystemBars();
    }

    @Override
    public void onResume() {
        super.onResume();
        // The page got ready for a floating window the system never opened.
        if (pipPrepared && !isInPictureInPictureMode()) dispatchPip(false, false);
        pipPrepared = false;
    }

    private PictureInPictureParams pipParams() {
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder();
        builder.setAspectRatio(new Rational(16, 9));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // The system floats the app by itself as the user leaves; asking
            // from onUserLeaveHint is too late once the home gesture has run.
            builder.setAutoEnterEnabled(pipArmed);
            // The window can be pinched to any size while it floats.
            builder.setSeamlessResizeEnabled(true);
        }
        return builder.build();
    }

    /**
     * The user is leaving the app (home, recents). If a video is on screen the
     * picture floats into the system's small window on its own - the sound
     * keeps playing and the window can be pinched to any size, exactly like a
     * video app. Nothing happens when only audio is playing.
     */
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (!pipArmed) return;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (isInPictureInPictureMode()) return;
        if (getBridge() == null || getBridge().getWebView() == null) return;
        // The page fills the screen with the picture first, so the floating
        // window shows the video rather than the app around it.
        pipPrepared = true;
        getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new Event('turkify-pip-prepare'));", null);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return;
        // Must happen now: a moment later the activity is already stopped
        // and the system refuses the window.
        enterPipNow();
    }

    /**
     * Sends the app into the system's floating window on demand (the page's own
     * button). False when the device is too old to have one.
     */
    boolean enterPip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        runOnUiThread(this::enterPipNow);
        return true;
    }

    private void enterPipNow() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (isInPictureInPictureMode()) return;
        boolean entered = false;
        try {
            entered = enterPictureInPictureMode(pipParams());
        } catch (Exception ignored) {
            // Fall through: the page is told to put its picture back.
        }
        // The system refused (not foreground, or already in PiP); the page
        // restores its picture right away.
        if (!entered) dispatchPip(false, false);
    }

    @Override
    public void onPictureInPictureModeChanged(boolean active, Configuration newConfig) {
        super.onPictureInPictureModeChanged(active, newConfig);
        if (active) {
            wasInPip = true;
        } else if (getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED)) {
            // Expanded back to full screen; a later stop is not the X button.
            wasInPip = false;
        }
        dispatchPip(active, false);
    }

    @Override
    public void onStop() {
        // Closing the floating window with its X stops the app: the picture
        // goes, the sound keeps playing through the playback service.
        if (wasInPip) {
            wasInPip = false;
            dispatchPip(false, true);
        }
        super.onStop();
    }

    private void dispatchPip(boolean active, boolean closed) {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        String script = "window.dispatchEvent(new CustomEvent('turkify-native-pip',{detail:{active:"
                + active + ",closed:" + closed + "}}));";
        getBridge().getWebView().evaluateJavascript(script, null);
    }

    /**
     * Asks once for the status-notification permission (Android 13+); the
     * playback service runs either way, only its notification may stay hidden.
     */
    void ensurePlaybackNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED) {
                return;
            }
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            if (prefs.getBoolean(KEY_ASKED_NOTIFICATIONS, false)) return;
            try {
                if (notificationPermission != null) {
                    notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS);
                    prefs.edit().putBoolean(KEY_ASKED_NOTIFICATIONS, true).apply();
                }
            } catch (Exception error) {
                // Registry not ready or invalid activity state; do not lock permanently so it can retry safely.
                android.util.Log.w("MainActivity", "Failed to launch POST_NOTIFICATIONS permission: " + error.getMessage(), error);
            }
        });
    }
}
