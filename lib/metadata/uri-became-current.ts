/**
 * Indexed time a metadata URI became current (ADR 0021 §b).
 * Sole owner for passport and verifier `lastMetadataChangeAt`.
 */

/**
 * Block time at which `newUri` became current on the row.
 * No prior URI (no row) or a different URI → `eventTime`; same URI → keep
 * `previousTime`.
 */
export function uriBecameCurrentAt(
  previousUri: string | null,
  previousTime: bigint,
  newUri: string,
  eventTime: bigint,
): bigint {
  if (previousUri == null) return eventTime;
  if (previousUri !== newUri) return eventTime;
  return previousTime;
}
