package com.cany38.turkify;

final class TurkifySettingsPullResult {
    static final String STATE_PULLED = "pulled";
    static final String STATE_NOT_STAGED = "not_staged";
    static final String STATE_ERROR = "error";

    final String state;
    final String error;
    final int historyEntries;

    private TurkifySettingsPullResult(String state, String error, int historyEntries) {
        this.state = state;
        this.error = error;
        this.historyEntries = Math.max(0, historyEntries);
    }

    static TurkifySettingsPullResult pulled(int historyEntries) {
        return new TurkifySettingsPullResult(STATE_PULLED, null, historyEntries);
    }

    static TurkifySettingsPullResult notStaged() {
        return new TurkifySettingsPullResult(STATE_NOT_STAGED, null, 0);
    }

    static TurkifySettingsPullResult error(String message) {
        String safe = message == null || message.isBlank() ? "Bilinmeyen aktarim hatasi." : message.trim();
        if (safe.length() > 320) safe = safe.substring(0, 320);
        return new TurkifySettingsPullResult(STATE_ERROR, safe, 0);
    }
}
