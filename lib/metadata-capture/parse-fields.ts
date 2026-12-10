/**
 * Field extraction from proven metadata bytes for storage columns (ADR 0020 §b).
 */

import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";

export function parsePassportFields(bytes: Uint8Array): {
  vin: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
} | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = parseMetadataJson(json);
  if (parsed == null) return null;
  return {
    vin: parsed.vin || null,
    make: parsed.make || null,
    model: parsed.model || null,
    year: parsed.year ?? null,
  };
}

export function parseKarProFields(
  bytes: Uint8Array,
): { slug: string | null } | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  const parsed = parseKarProMetadataJson(text);
  if (parsed == null) return null;
  const slug = parsed.slug.trim();
  if (!slug) return null;
  return { slug };
}
