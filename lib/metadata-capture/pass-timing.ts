export const METADATA_CAPTURE_PASS_INTERVAL_MS = 15_000;

/**
 * Staleness bound for `/metadata-status` last-pass freshness — equal to the
 * in-memory retry ceiling in `run-pass.ts` (ADR 0020 §c).
 */
export const METADATA_CAPTURE_STALE_AFTER_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * Capture-health bound for the oldest *recoverable* pending URI (ADR 0020
 * amendment). Must sit above the 6 h retry ceiling and well below the shortest
 * ephemeral retention (~3 days on the sandbox row).
 */
export const METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS =
  12 * 60 * 60 * 1000; // 12 hours
