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

function requestBody(input: RequestInfo | URL, init?: RequestInit): string | null {
  const body = init?.body;
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new TypeError("Native Turkify requests require a text body.");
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

    const headers = Object.fromEntries(requestHeaders(input, init).entries());
    const method = init?.method?.toUpperCase() ??
      (typeof Request !== "undefined" && input instanceof Request
        ? input.method.toUpperCase()
        : "GET");
    const pending = nativeBridge.request({
      url,
      method,
      headers,
      body: requestBody(input, init),
    });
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

