package com.cany38.turkify;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

import java.io.FilterInputStream;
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

            InputStream stream = context.getContentResolver().openInputStream(contentUri);
            if (stream == null) return null;
            if (totalLength <= 0) totalLength = stream.available();

            Map<String, String> requestHeaders = request.getRequestHeaders();
            String rangeHeader = requestHeaders != null ? (requestHeaders.get("Range") != null ? requestHeaders.get("Range") : requestHeaders.get("range")) : null;

            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");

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
                    return new WebResourceResponse(mimeType, null, 416, "Range Not Satisfiable", headers, null);
                }

                long toSkip = fromRange;
                while (toSkip > 0) {
                    long s = stream.skip(toSkip);
                    if (s <= 0) {
                        if (stream.read() == -1) break;
                        toSkip--;
                    } else {
                        toSkip -= s;
                    }
                }

                if (toRange >= fromRange) {
                    long contentLength = toRange - fromRange + 1;
                    stream = new BoundedInputStream(stream, contentLength);
                    headers.put("Content-Length", String.valueOf(contentLength));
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
            return null;
        }
    }

    private static class BoundedInputStream extends FilterInputStream {
        private long remaining;

        BoundedInputStream(InputStream in, long length) {
            super(in);
            this.remaining = length;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = super.read();
            if (b != -1) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int read = super.read(b, off, toRead);
            if (read != -1) remaining -= read;
            return read;
        }

        @Override
        public int available() throws IOException {
            return (int) Math.min(super.available(), remaining);
        }
    }
}
