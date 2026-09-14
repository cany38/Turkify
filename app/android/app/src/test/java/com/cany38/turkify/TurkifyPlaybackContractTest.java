package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.fail;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class TurkifyPlaybackContractTest {
    @Test
    public void acceptsOnlySupportedTransportCommands() {
        assertEquals("play", TurkifyPlaybackContract.cleanCommand("play"));
        assertEquals("pause", TurkifyPlaybackContract.cleanCommand("pause"));
        assertEquals("next", TurkifyPlaybackContract.cleanCommand("next"));
        assertEquals("previous", TurkifyPlaybackContract.cleanCommand("previous"));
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
}
