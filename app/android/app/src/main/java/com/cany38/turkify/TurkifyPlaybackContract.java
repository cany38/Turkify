package com.cany38.turkify;

final class TurkifyPlaybackContract {
    static final String BROADCAST_COMMAND = "com.cany38.turkify.playback.COMMAND";
    static final String EXTRA_COMMAND = "command";

    static final String COMMAND_PLAY = "play";
    static final String COMMAND_PAUSE = "pause";
    static final String COMMAND_NEXT = "next";
    static final String COMMAND_PREVIOUS = "previous";

    static final String ACTION_PLAY = "com.cany38.turkify.playback.PLAY";
    static final String ACTION_PAUSE = "com.cany38.turkify.playback.PAUSE";
    static final String ACTION_NEXT = "com.cany38.turkify.playback.NEXT";
    static final String ACTION_PREVIOUS = "com.cany38.turkify.playback.PREVIOUS";

    private TurkifyPlaybackContract() {}

    static String cleanCommand(String value) {
        if (COMMAND_PLAY.equals(value)
                || COMMAND_PAUSE.equals(value)
                || COMMAND_NEXT.equals(value)
                || COMMAND_PREVIOUS.equals(value)) {
            return value;
        }
        return null;
    }

    static String commandForServiceAction(String action) {
        if (ACTION_PLAY.equals(action)) return COMMAND_PLAY;
        if (ACTION_PAUSE.equals(action)) return COMMAND_PAUSE;
        if (ACTION_NEXT.equals(action)) return COMMAND_NEXT;
        if (ACTION_PREVIOUS.equals(action)) return COMMAND_PREVIOUS;
        return null;
    }

    static boolean shouldRequestNativeAudioFocus(boolean webViewDecodesAudio) {
        return !webViewDecodesAudio;
    }
}
