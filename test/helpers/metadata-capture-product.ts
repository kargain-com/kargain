/**
 * Product-facing vinCheck / buy-risk port for ADR 0020 §d (test-only until #101).
 * Expected values are written here — not computed by today's product code.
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

/**
 * Reference vinCheck (ADR §d). unknown without a document or without a VIN.
 */
export function vinCheckFromDocument(input: VinCheckInput): VinCheck {
  if (!input.hasDocument) return "unknown";
  if (input.vin == null || input.vin.trim() === "") return "unknown";
  if (input.otherWithSameVin > 0) return "duplicate";
  return "no_duplicate_found";
}

export type BuyRiskInput = {
  passportStatus: "UNVERIFIED" | "VERIFIED" | "DISPUTED";
  vinCheck: VinCheck;
};

/**
 * Reference buy-risk: unknown VIN requires acknowledgment (ADR §d), along with
 * unverified / disputed / duplicate.
 */
export function needsBuyRiskAckForVinCheck(input: BuyRiskInput): boolean {
  return (
    input.passportStatus === "UNVERIFIED" ||
    input.passportStatus === "DISPUTED" ||
    input.vinCheck === "duplicate" ||
    input.vinCheck === "unknown"
  );
}

/**
 * Planted defect: treat unknown as "no duplicate" (today's duplicateVin:false class).
 */
export function plantedUnknownAsNoDuplicate(input: VinCheckInput): VinCheck {
  const v = vinCheckFromDocument(input);
  return v === "unknown" ? "no_duplicate_found" : v;
}

/**
 * Planted defect: buy-risk ignores unknown (mirrors needsBuyRiskAck + duplicateVin only).
 */
export function plantedBuyRiskIgnoresUnknown(input: BuyRiskInput): boolean {
  return (
    input.passportStatus === "UNVERIFIED" ||
    input.passportStatus === "DISPUTED" ||
    input.vinCheck === "duplicate"
  );
}
