/**
 * Sole owner: chain unix time for the local SVM stand.
 * Host `Date.now()` must not enter program-facing timestamps.
 */
import type { Conn } from "./stand-passport-commerce.ts";

/** Confirmed slot → blockTime. Null blockTime is an error, never a host fallback. */
export async function standBlockTimeUnix(conn: Conn): Promise<number> {
  const slot = await conn.getSlot("confirmed");
  const t = await conn.getBlockTime(slot);
  if (t == null) {
    throw new Error("standBlockTimeUnix: getBlockTime returned null");
  }
  return t;
}

/** Recall cooldown (seconds) — matches `RECALL_COOLDOWN_SECS` in consignment-base. */
export const STAND_RECALL_COOLDOWN_SECS = 7 * 24 * 60 * 60;

/**
 * `requested_at` for ForceRecallRequestedAt: chain now minus the cooldown so
 * ForceRecall is immediately ready against the same Clock.
 */
export async function standRecallRequestedAtPastCooldown(
  conn: Conn,
): Promise<number> {
  const now = await standBlockTimeUnix(conn);
  return now - STAND_RECALL_COOLDOWN_SECS;
}
