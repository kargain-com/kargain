/** D6 convention: last disputer withdraws via a discrepancy record with this prefix. */

export const DISPUTE_WITHDRAWN_PREFIX = "[dispute-withdrawn]";

export function isDisputeWithdrawnRecord(
  recordType: string,
  description: string,
  author: string,
  lastDisputer: string,
): boolean {
  if (recordType !== "discrepancy") return false;
  if (!lastDisputer || author.toLowerCase() !== lastDisputer.toLowerCase()) {
    return false;
  }
  return description.trim().startsWith(DISPUTE_WITHDRAWN_PREFIX);
}
