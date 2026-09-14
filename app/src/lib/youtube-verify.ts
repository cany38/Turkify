/**
 * Shared contract for YouTube key verification.
 *
 * Same pattern as the Spotify side: one POST, an NDJSON stream, results step
 * by step. The step list is shorter on purpose: a real search attempt on
 * YouTube would burn 100 quota units (10,000 a day total), so verification
 * runs a 1-unit `videos.list` call instead. Passing it means the key is
 * valid, the API is on and quota is available.
 */

/** `format` runs client side, `key` server side. */
export type YtVerifyStepId = "format" | "key";

export type YtVerifyStatus = "pending" | "running" | "ok" | "fail";

export interface YtVerifyEvent {
  step: YtVerifyStepId;
  status: YtVerifyStatus;
  /** Set only on `fail`. */
  message?: string;
}

export const YT_VERIFY_STEP_ORDER: YtVerifyStepId[] = ["format", "key"];

export function isYtVerifyEvent(value: unknown): value is YtVerifyEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.step !== "string" || typeof v.status !== "string") return false;
  if (!YT_VERIFY_STEP_ORDER.includes(v.step as YtVerifyStepId)) return false;
  return ["pending", "running", "ok", "fail"].includes(v.status);
}
