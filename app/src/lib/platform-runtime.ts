export type RuntimeKind = "server" | "android";
export type RuntimeTransport = "http" | "native";

export function classifyRuntimeRequest(
  kind: RuntimeKind,
  input: string,
): RuntimeTransport {
  return kind === "android" && input.startsWith("/api/") ? "native" : "http";
}

