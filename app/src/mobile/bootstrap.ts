import {
  classifyRuntimeRequest,
  type RuntimeKind,
} from "../lib/platform-runtime.ts";

export interface NativeRuntimeRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface NativeRuntimeResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface NativeRuntimeBridge {
  request(request: NativeRuntimeRequest): Promise<NativeRuntimeResponse>;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  if (init?.headers) return new Headers(init.headers);
  if (typeof Request !== "undefined" && input instanceof Request) {
    return new Headers(input.headers);
  }
  return new Headers();
}

/**
 * Binary bodies cannot cross the Capacitor bridge as strings, and the audio
 * element is the only other thing allowed to move bytes. File uploads from
 * the phone (the Files page) ride along as base64 with an encoding header
 * the native side decodes.
 */
async function buildNativeRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<NativeRuntimeRequest> {
  const headers = Object.fromEntries(requestHeaders(input, init).entries());
  const method = init?.method?.toUpperCase() ??
    (typeof Request !== "undefined" && input instanceof Request
      ? input.method.toUpperCase()
      : "GET");
  const body = init?.body;

  if (body === undefined || body === null) {
    return { url: requestUrl(input), method, headers, body: null };
  }
  if (typeof body === "string") {
    return { url: requestUrl(input), method, headers, body };
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return { url: requestUrl(input), method, headers, body: body.toString() };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    headers["X-Turkify-Body-Encoding"] = "base64";
    return { url: requestUrl(input), method, headers, body: btoa(binary) };
  }
  throw new TypeError("Native Turkify requests require a text or blob body.");
}

export function createRuntimeFetch(
  kind: RuntimeKind,
  httpFetch: typeof fetch,
  nativeBridge: NativeRuntimeBridge,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    if (classifyRuntimeRequest(kind, url) === "http") {
      return httpFetch(input, init);
    }

    const nativeRequest = await buildNativeRequest(input, init);
    const pending = nativeBridge.request(nativeRequest);
    // The native call cannot be taken back, but the page must not wait on it:
    // an aborted fetch rejects at once, as it does in a browser. Without this
    // a cancelled download or a timed-out read hung until the bridge answered.
    const signal = init?.signal ??
      (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);
    const nativeResponse = signal
      ? await new Promise<NativeRuntimeResponse>((resolve, reject) => {
          const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
          pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        })
      : await pending;

    return new Response(nativeResponse.body ?? null, {
      status: nativeResponse.status,
      headers: nativeResponse.headers,
    });
  };
}

