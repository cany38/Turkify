package com.cany38.turkify;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/** Capacitor's client plus the native `/api/stream` pipe (search hits play without downloading). */
public class TurkifyWebViewClient extends BridgeWebViewClient {
    private final Bridge bridge;

    public TurkifyWebViewClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String host = bridge.getHost() == null ? "localhost" : bridge.getHost();
        if ("GET".equalsIgnoreCase(request.getMethod())
                && host.equalsIgnoreCase(String.valueOf(url.getHost()))
                && "/api/stream".equals(url.getPath())) {
            return TurkifyStreamProxy.serve(request);
        }
        return super.shouldInterceptRequest(view, request);
    }
}
