/**
 * Re-export the product ANS-104 proof so fixture suites cannot drift from the
 * capture owner (ADR 0020 Context 10).
 */

export {
  bufToB64url,
  proveMetadataDocument,
  signatureIdMatches,
  type ProofResult,
} from "@/lib/metadata-capture/ans104-proof";
