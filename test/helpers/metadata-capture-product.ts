/**
 * Planted vinCheck / buy-risk defects for ADR 0020 §d.
 * Reference behaviour is the production owners (lib/passport/vin-check.ts,
 * lib/passport/trust-signals.ts) imported directly by the test.
 */

import {
  vinCheckFromDocument,
  type VinCheck,
  type VinCheckInput,
} from "../../lib/passport/vin-check.ts";

export type { VinCheck, VinCheckInput };

export type BuyRiskInput = {
  passportStatus: "UNVERIFIED" | "VERIFIED" | "DISPUTED";
  vinCheck: VinCheck;
};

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
