/**
 * GraphQL signature header fields that prove ANS-104 metadata bytes (ADR 0020 §c).
 */

export type SignatureHeader = {
  id: string;
  signature: string;
  signatureType: number;
  anchor: string | null;
  recipient: string;
  tags: Array<{ name: string; value: string }>;
  owner: { key: string };
  data: { size: number };
};
