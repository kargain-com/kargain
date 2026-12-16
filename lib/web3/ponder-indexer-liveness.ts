/**
 * Sole owner of the public indexer `/status` freshness bound used by the
 * indexer-liveness canary (#142).
 *
 * Value: 600_000 ms (10 minutes) — equal to `PONDER_READY200_TIMEOUT_MS`
 * (ADR 0016 §g / `scripts/lib/ponder-readiness-probe.ts`).
 *
 * Why this number:
 * - Block times on commercial EVM chains are ~2 s (Base Sepolia) and ~12 s
 *   (Ethereum Sepolia). Omnichain ordering waits on both networks, so healthy
 *   tip lag is seconds to tens of seconds — far below 10 minutes.
 * - A planned deploy switch may leave `/ready` non-200 for up to 600 s
 *   (`switch=catching_up` is still a green deploy). The liveness schedule
 *   (5 min) tolerates at most ~2 red ticks during that window; the first
 *   green run closes the maintainer issue.
 * - A writer that answers `/ready` 200 but does not advance indexed block
 *   timestamps past a full catch-up budget is an outage / restart loop, not
 *   a planned switch.
 */

/** Newest indexed block timestamp must be within this age of wall clock. */
export const INDEXER_STATUS_FRESHNESS_MS = 600_000;
