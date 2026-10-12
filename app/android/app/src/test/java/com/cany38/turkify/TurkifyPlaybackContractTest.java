package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.fail;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.media.AudioDeviceInfo;

import org.junit.Test;

public class TurkifyPlaybackContractTest {
    @Test
    public void acceptsOnlySupportedTransportCommands() {
        assertEquals("play", TurkifyPlaybackContract.cleanCommand("play"));
        assertEquals("pause", TurkifyPlaybackContract.cleanCommand("pause"));
        assertEquals("next", TurkifyPlaybackContract.cleanCommand("next"));
        assertEquals("previous", TurkifyPlaybackContract.cleanCommand("previous"));
        assertEquals("like", TurkifyPlaybackContract.cleanCommand("like"));
        assertNull(TurkifyPlaybackContract.cleanCommand("delete"));
        assertNull(TurkifyPlaybackContract.cleanCommand(null));
    }

    @Test
    public void mapsServiceActionsToWebCommands() {
        assertEquals(
                TurkifyPlaybackContract.COMMAND_PAUSE,
                TurkifyPlaybackContract.commandForServiceAction(TurkifyPlaybackContract.ACTION_PAUSE));
        assertEquals(
                TurkifyPlaybackContract.COMMAND_NEXT,
                TurkifyPlaybackContract.commandForServiceAction(TurkifyPlaybackContract.ACTION_NEXT));
        assertEquals(
                TurkifyPlaybackContract.COMMAND_LIKE,
                TurkifyPlaybackContract.commandForServiceAction(TurkifyPlaybackContract.ACTION_LIKE));
        assertNull(TurkifyPlaybackContract.commandForServiceAction("unknown"));
    }

    @Test
    public void webViewDecoderKeepsNativeServiceFromClaimingAudioFocus() throws Exception {
        try {
            var policy = TurkifyPlaybackContract.class.getDeclaredMethod(
                    "shouldRequestNativeAudioFocus", boolean.class);
            assertFalse((boolean) policy.invoke(null, true));
        } catch (NoSuchMethodException missingPolicy) {
            fail("Playback contract must define WebView audio-focus ownership");
        }
    }

    @Test
    public void notificationDismissalIsRestoredOnlyWhilePlaybackIsActive() {
        assertTrue(TurkifyPlaybackContract.shouldRestoreNotificationAfterDismissal(true));
        assertFalse(TurkifyPlaybackContract.shouldRestoreNotificationAfterDismissal(false));
    }

    @Test
    public void onlyDetachableOutputsPausePlaybackWhenLost() {
        assertTrue(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_WIRED_HEADPHONES));
        assertTrue(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_WIRED_HEADSET));
        assertTrue(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP));
        assertTrue(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_BLE_HEADSET));
        assertTrue(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_USB_HEADSET));
        assertFalse(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER));
        assertFalse(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE));
        assertFalse(TurkifyPlaybackContract.isDetachableOutput(AudioDeviceInfo.TYPE_BLUETOOTH_SCO));
    }

    @Test
    public void headsetKeyTogglesExceptRightAfterAnOutputConnects() {
        assertEquals("pause", TurkifyPlaybackContract.mediaKeyCommand(true, true, false));
        assertEquals("play", TurkifyPlaybackContract.mediaKeyCommand(false, false, false));
        // A car or headset announcing itself with PLAY must not stop the music.
        assertNull(TurkifyPlaybackContract.mediaKeyCommand(true, true, true));
        assertEquals("play", TurkifyPlaybackContract.mediaKeyCommand(true, false, true));
        assertEquals("pause", TurkifyPlaybackContract.mediaKeyCommand(false, true, true));
        assertNull(TurkifyPlaybackContract.mediaKeyCommand(false, false, true));
    }

    @Test
    public void playbackPositionIsClampedToKnownDuration() {
        assertEquals(0L, TurkifyPlaybackContract.clampPlaybackPosition(-1L, 100_000L));
        assertEquals(42_000L, TurkifyPlaybackContract.clampPlaybackPosition(42_000L, 100_000L));
        assertEquals(100_000L, TurkifyPlaybackContract.clampPlaybackPosition(120_000L, 100_000L));
        assertEquals(120_000L, TurkifyPlaybackContract.clampPlaybackPosition(120_000L, 0L));
    }
}
