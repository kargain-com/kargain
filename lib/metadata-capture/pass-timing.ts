export const METADATA_CAPTURE_PASS_INTERVAL_MS = 15_000;
/** Staleness bound for /metadata-status canary — well under ~3-day sandbox retention. */
export const METADATA_CAPTURE_STALE_AFTER_MS = 6 * 60 * 60 * 1000; // 6 hours