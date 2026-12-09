package com.cany38.turkify;

/** Native-side contract for the answer returned by WebView.evaluateJavascript. */
final class TurkifyBackNavigation {
    private TurkifyBackNavigation() {}

    static boolean handledResult(String value) {
        return value != null && "true".equals(value.trim());
    }
}
