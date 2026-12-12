/**
 * Stand-local GraphQL header parse (ADR 0020 §c fields only).
 * Independent of lib/metadata-capture/http-gateway — type from lengths at proof;
 * no signatureType / data.size checks.
 */

import type { SignatureHeader } from "../fixtures/ar-gateway-metadata/index.ts";

export function parseStandSignatureHeader(
  raw: unknown,
): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string") return null;
  if (typeof o.signature !== "string") return null;
  if (o.anchor != null && typeof o.anchor !== "string") return null;
  if (typeof o.recipient !== "string") return null;
  if (o.owner == null || typeof o.owner !== "object" || Array.isArray(o.owner)) {
    return null;
  }
  const ownerKey = (o.owner as { key?: unknown }).key;
  if (typeof ownerKey !== "string") return null;
  if (!Array.isArray(o.tags)) return null;
  const tags: Array<{ name: string; value: string }> = [];
  for (const t of o.tags) {
    if (t == null || typeof t !== "object") return null;
    const name = (t as { name?: unknown }).name;
    const value = (t as { value?: unknown }).value;
    if (typeof name !== "string" || typeof value !== "string") return null;
    tags.push({ name, value });
  }
  return {
    id: o.id,
    signature: o.signature,
    anchor: typeof o.anchor === "string" ? o.anchor : null,
    recipient: o.recipient,
    tags,
    owner: { key: ownerKey },
  };
}
