/**
 * Owner of the product vinCheck vocabulary (ADR 0020 §d).
 * The only place a vinCheck is computed is attachVinChecks in
 * src/lib/ponder-passport-entity.ts, through vinCheckFromDocument below.
 * Everything downstream reads the wire value through parseVinCheck once.
 */

export type VinCheck = "duplicate" | "no_duplicate_found" | "unknown";

export type VinCheckInput = {
  /** Document present for this passport URI? */
  hasDocument: boolean;
  /** VIN extracted from the document, if any. */
  vin: string | null;
  /** Other passports in the same VM scope with the same VIN and a document. */
  otherWithSameVin: number;
};

/** unknown without a document or without a VIN. */
export function vinCheckFromDocument(input: VinCheckInput): VinCheck {
  if (!input.hasDocument) return "unknown";
  if (input.vin == null || input.vin.trim() === "") return "unknown";
  if (input.otherWithSameVin > 0) return "duplicate";
  return "no_duplicate_found";
}

const VIN_CHECK_VALUES: ReadonlySet<string> = new Set<VinCheck>([
  "duplicate",
  "no_duplicate_found",
  "unknown",
]);

/** Wire value → VinCheck; a missing or unrecognised value is `unknown`. */
export function parseVinCheck(raw: unknown): VinCheck {
  return typeof raw === "string" && VIN_CHECK_VALUES.has(raw)
    ? (raw as VinCheck)
    : "unknown";
}
