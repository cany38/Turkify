package com.cany38.turkify;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

import java.io.IOException;
import java.io.InputStream;
import java.net.URLConnection;
import java.util.HashMap;
import java.util.Map;

/** Capacitor's client plus native `/api/stream` and local media content URI resolution with range request support. */
public class TurkifyWebViewClient extends BridgeWebViewClient {
    private final Bridge bridge;

    public TurkifyWebViewClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        if (url == null) return super.shouldInterceptRequest(view, request);

        String host = bridge.getHost() == null ? "localhost" : bridge.getHost();
        if ("GET".equalsIgnoreCase(request.getMethod())
                && host.equalsIgnoreCase(String.valueOf(url.getHost()))
                && "/api/stream".equals(url.getPath())) {
            return TurkifyStreamProxy.serve(request);
        }

        if ("content".equalsIgnoreCase(url.getScheme())) {
            WebResourceResponse response = serveContentUri(url, request);
            if (response != null) return response;
        }

        return super.shouldInterceptRequest(view, request);
    }

    private WebResourceResponse serveContentUri(Uri contentUri, WebResourceRequest request) {
        InputStream stream = null;
        try {
            Context context = bridge.getContext();
            if (context == null) return null;
            String mimeType = context.getContentResolver().getType(contentUri);
            if (mimeType == null) {
                mimeType = URLConnection.guessContentTypeFromName(contentUri.toString());
            }
            if (mimeType == null) mimeType = "audio/mpeg";

            long totalLength = -1;
            try {
                AssetFileDescriptor afd = context.getContentResolver().openAssetFileDescriptor(contentUri, "r");
                if (afd != null) {
                    totalLength = afd.getLength();
                    afd.close();
                }
            } catch (Exception ignored) {}

            stream = context.getContentResolver().openInputStream(contentUri);
            if (stream == null) return null;

            Map<String, String> requestHeaders = request.getRequestHeaders();
            String rangeHeader = requestHeaders != null ? (requestHeaders.get("Range") != null ? requestHeaders.get("Range") : requestHeaders.get("range")) : null;

            Map<String, String> headers = new HashMap<>();
            if (totalLength > 0) {
                headers.put("Accept-Ranges", "bytes");
            } else {
                // InputStream.available() is only a non-blocking read hint,
                // never the total length. An unknown-length content stream
                // must not advertise Content-Length or a byte range.
                headers.put("Accept-Ranges", "none");
            }

            if (totalLength <= 0) {
                return new WebResourceResponse(mimeType, null, 200, "OK", headers, stream);
            }

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                long fromRange = 0;
                long toRange = totalLength > 0 ? totalLength - 1 : -1;
                if (spec.startsWith("-")) {
                    long suffix = Long.parseLong(spec.substring(1).trim());
                    if (totalLength > 0) {
                        fromRange = Math.max(0, totalLength - suffix);
                        toRange = totalLength - 1;
                    }
                } else {
                    String[] parts = spec.split("-", 2);
                    fromRange = Long.parseLong(parts[0].trim());
                    if (parts.length > 1 && !parts[1].trim().isEmpty()) {
                        toRange = Long.parseLong(parts[1].trim());
                    } else if (totalLength > 0) {
                        toRange = totalLength - 1;
                    }
                }

                if (totalLength > 0 && (fromRange > toRange || fromRange >= totalLength)) {
                    headers.put("Content-Range", "bytes */" + totalLength);
                    // No body goes out with a 416, so the WebView never closes
                    // this stream: it has to be closed here.
                    closeQuietly(stream);
                    return new WebResourceResponse(mimeType, null, 416, "Range Not Satisfiable", headers, null);
                }

                // The stream goes back whole and unskipped: the WebView reads
                // the request's Range header itself and skips to the start on
                // its own. Skipping here as well lands at twice the offset.
                if (toRange >= fromRange) {
                    headers.put("Content-Range", "bytes " + fromRange + "-" + toRange + "/" + (totalLength > 0 ? totalLength : "*"));
                } else {
                    headers.put("Content-Range", "bytes " + fromRange + "-*/" + (totalLength > 0 ? totalLength : "*"));
                }
                return new WebResourceResponse(mimeType, null, 206, "Partial Content", headers, stream);
            }

            if (totalLength > 0) {
                headers.put("Content-Length", String.valueOf(totalLength));
            }
            return new WebResourceResponse(mimeType, null, 200, "OK", headers, stream);
        } catch (Exception e) {
            closeQuietly(stream);
            return null;
        }
    }

    private static void closeQuietly(InputStream stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (IOException ignored) {
            // Nothing left to do about it.
        }
    }
}
