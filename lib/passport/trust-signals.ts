import type { PassportStatus, PonderPassportDetail } from "@/lib/types/ponder";
import type { VinCheck } from "@/lib/passport/vin-check";

/** Unverified, disputed, duplicate or unknown VIN requires acknowledgment (ADR 0020 §d). */
export function needsBuyRiskAck(params: {
  passportStatus: PassportStatus;
  vinCheck: VinCheck;
}): boolean {
  return (
    params.passportStatus === "UNVERIFIED" ||
    params.passportStatus === "DISPUTED" ||
    params.vinCheck === "duplicate" ||
    params.vinCheck === "unknown"
  );
}

export function showFixedAfterDisputeBanner(
  passport: Pick<
    PonderPassportDetail,
    | "hadDispute"
    | "status"
    | "lastMetadataChangeAt"
    | "lastVerificationResetAt"
    | "lastDisputeResolvedAt"
  >,
): boolean {
  if (!passport.hadDispute || passport.status !== "UNVERIFIED") return false;

  const meta = BigInt(passport.lastMetadataChangeAt || "0");
  if (meta <= 0n) return false;

  const reset = BigInt(passport.lastVerificationResetAt || "0");
  const resolved = BigInt(passport.lastDisputeResolvedAt || "0");

  if (reset > 0n && meta > reset) return true;
  if (resolved > 0n && meta > resolved) return true;

  return false;
}
