export type RuntimeKind = "server" | "android" | "ios";
export type RuntimeTransport = "http" | "native";

export function classifyRuntimeRequest(
  kind: RuntimeKind,
  input: string,
): RuntimeTransport {
  return kind !== "server" && input.startsWith("/api/") ? "native" : "http";
}
