/**
 * Shared contract for Spotify key verification.
 *
 * Verification runs as a single POST request and streams results as NDJSON
 * step by step, so the panel can tick each step the moment it lands.
 */

/** `format` runs client side, the rest server side. */
export type VerifyStepId = "format" | "token" | "search";

export type VerifyStatus = "pending" | "running" | "ok" | "fail";

export interface VerifyEvent {
  step: VerifyStepId;
  status: VerifyStatus;
  /** Set only on `fail`. */
  message?: string;
}

export const VERIFY_STEP_ORDER: VerifyStepId[] = ["format", "token", "search"];

/** Validates whether an NDJSON line is a legit event. */
export function isVerifyEvent(value: unknown): value is VerifyEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.step !== "string" || typeof v.status !== "string") return false;
  if (!VERIFY_STEP_ORDER.includes(v.step as VerifyStepId)) return false;
  return ["pending", "running", "ok", "fail"].includes(v.status);
}
