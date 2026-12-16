/**
 * Sole owner of the public indexer `/status` freshness bound for the
 * indexer-liveness canary (#142). One consumer: `runIndexerLivenessCanary`.
 *
 * Value: 600_000 ms (10 minutes).
 *
 * Reason (independent of deploy probe timeouts):
 * - Commercial EVM block times are ~2 s (Base Sepolia) and ~12 s (Ethereum
 *   Sepolia). Omnichain ordering waits on both networks, so healthy tip lag
 *   is seconds to tens of seconds — far below 10 minutes.
 * - A planned deploy switch may leave `/ready` non-200 for up to the deploy
 *   ready200 budget (600 s). The liveness schedule (5 min) tolerates at most
 *   ~2 red ticks during that window; the first green run closes the issue.
 * - A writer that answers `/ready` 200 but does not advance indexed block
 *   timestamps past this bound is an outage / restart loop, not a planned
 *   switch.
 */

/** Newest indexed block timestamp must be within this age of wall clock. */
export const INDEXER_STATUS_FRESHNESS_MS = 600_000;
