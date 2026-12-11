/**
 * GraphQL signature header fields that prove ANS-104 metadata bytes (ADR 0020 §c).
 * Fields are signature, owner, target (recipient), anchor and tags — not
 * signatureType or data.size (those are not in the ADR header set).
 */

export type SignatureHeader = {
  id: string;
  signature: string;
  anchor: string | null;
  recipient: string;
  tags: Array<{ name: string; value: string }>;
  owner: { key: string };
};

/**
 * Signature type from owner / signature byte lengths among the accepted types.
 * Type 3 (Ethereum): 65 / 65. Type 4 (Solana): 32 / 64. Any other pair is not captured.
 */
export function signatureTypeFromLengths(
  ownerLen: number,
  signatureLen: number,
): 3 | 4 | null {
  if (ownerLen === 65 && signatureLen === 65) return 3;
  if (ownerLen === 32 && signatureLen === 64) return 4;
  return null;
}
