package com.cany38.turkify;

import android.media.AudioDeviceInfo;

final class TurkifyPlaybackContract {
    static final String BROADCAST_COMMAND = "com.cany38.turkify.playback.COMMAND";
    static final String EXTRA_COMMAND = "command";

    static final String COMMAND_PLAY = "play";
    static final String COMMAND_PAUSE = "pause";
    static final String COMMAND_NEXT = "next";
    static final String COMMAND_PREVIOUS = "previous";
    static final String COMMAND_LIKE = "like";
    static final String COMMAND_SEEK = "seek";

    static final String ACTION_PLAY = "com.cany38.turkify.playback.PLAY";
    static final String ACTION_PAUSE = "com.cany38.turkify.playback.PAUSE";
    static final String ACTION_NEXT = "com.cany38.turkify.playback.NEXT";
    static final String ACTION_PREVIOUS = "com.cany38.turkify.playback.PREVIOUS";
    static final String ACTION_PREV = "com.cany38.turkify.playback.PREV";
    static final String ACTION_LIKE = "com.cany38.turkify.playback.LIKE";
    static final String ACTION_NOTIFICATION_DISMISSED =
            "com.cany38.turkify.playback.NOTIFICATION_DISMISSED";

    static final String EXTRA_ACTION = "action";
    static final String EXTRA_POSITION_SECONDS = "seconds";

    private TurkifyPlaybackContract() {}

    static String cleanCommand(String value) {
        if (value == null) return null;
        String trimmed = value.trim().toLowerCase();
        if (COMMAND_PLAY.equals(trimmed)
                || COMMAND_PAUSE.equals(trimmed)
                || COMMAND_NEXT.equals(trimmed)
                || COMMAND_PREVIOUS.equals(trimmed)
                || "prev".equals(trimmed)
                || COMMAND_LIKE.equals(trimmed)
                || COMMAND_SEEK.equals(trimmed)) {
            return "prev".equals(trimmed) ? COMMAND_PREVIOUS : trimmed;
        }
        return null;
    }

    static String commandForServiceAction(String action) {
        if (action == null) return null;
        if (ACTION_PLAY.equals(action) || "play".equalsIgnoreCase(action)) return COMMAND_PLAY;
        if (ACTION_PAUSE.equals(action) || "pause".equalsIgnoreCase(action)) return COMMAND_PAUSE;
        if (ACTION_NEXT.equals(action) || "next".equalsIgnoreCase(action)) return COMMAND_NEXT;
        if (ACTION_PREVIOUS.equals(action) || ACTION_PREV.equals(action)
                || "previous".equalsIgnoreCase(action) || "prev".equalsIgnoreCase(action)) {
            return COMMAND_PREVIOUS;
        }
        if (ACTION_LIKE.equals(action) || "like".equalsIgnoreCase(action)) return COMMAND_LIKE;
        return null;
    }

    static boolean shouldRequestNativeAudioFocus(boolean webViewDecodesAudio) {
        return !webViewDecodesAudio;
    }

    static boolean shouldRestoreNotificationAfterDismissal(boolean playing) {
        return playing;
    }

    /**
     * Outputs whose loss should pause playback: the same set Android uses for
     * ACTION_AUDIO_BECOMING_NOISY. The built-in speaker and earpiece never
     * disconnect, and a call-only SCO route comes and goes with calls.
     */
    static boolean isDetachableOutput(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL:
            case AudioDeviceInfo.TYPE_AUX_LINE:
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_DOCK:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_HEARING_AID:
            case AudioDeviceInfo.TYPE_BLE_HEADSET:
            case AudioDeviceInfo.TYPE_BLE_SPEAKER:
            case AudioDeviceInfo.TYPE_BLE_BROADCAST:
                return true;
            default:
                return false;
        }
    }

    /**
     * Resolves a headset PLAY/PAUSE key. Normally a tap is a toggle, because
     * the headset's own idea of the state drifts from ours. Right after an
     * output connects, though, cars and headsets send an unprompted PLAY;
     * toggling that would stop the music the moment they connect, so in that
     * window the key is taken literally. Null means nothing to do.
     */
    static String mediaKeyCommand(boolean keyIsPlay, boolean playing, boolean outputJustConnected) {
        if (!outputJustConnected) return playing ? COMMAND_PAUSE : COMMAND_PLAY;
        if (keyIsPlay == playing) return null;
        return keyIsPlay ? COMMAND_PLAY : COMMAND_PAUSE;
    }

    static long clampPlaybackPosition(long positionMs, long durationMs) {
        long safePosition = Math.max(0L, positionMs);
        return durationMs > 0L ? Math.min(safePosition, durationMs) : safePosition;
    }
}
