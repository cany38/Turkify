package com.cany38.turkify;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.List;

public class TurkifySuggestTest {
    @Test
    public void decodesUtf8AndWindows1254Bodies() {
        String body = "[\"şarkı\",[\"şarkı sözleri\"]]";
        assertEquals(body, TurkifySearchService.decodeSuggestBody(body.getBytes(StandardCharsets.UTF_8)));
        assertEquals(body, TurkifySearchService.decodeSuggestBody(body.getBytes(Charset.forName("windows-1254"))));
    }

    @Test
    public void keepsEightUniqueStringSuggestions() throws Exception {
        List<String> values = TurkifySearchService.parseSuggestions(
                "[\"a\",[\"a1\",\"a1\",3,\"a2\",\"a3\",\"a4\",\"a5\",\"a6\",\"a7\",\"a8\",\"a9\"]]");
        assertEquals(List.of("a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"), values);
        assertEquals(List.of(), TurkifySearchService.parseSuggestions("[\"a\"]"));
    }
}
