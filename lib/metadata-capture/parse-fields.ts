/**
 * Field extraction from proven metadata bytes for storage columns (ADR 0020 §b).
 *
 * Passport fields go through the product parser. KarPro stores only `slug` here:
 * the full KarPro parser pulls `lib/geo`, which is outside the capture/indexer
 * path closure — slug acceptance matches the product rule without that import.
 */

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
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (json == null || typeof json !== "object" || Array.isArray(json)) {
    return null;
  }
  const record = json as Record<string, unknown>;
  if (record.version !== "1.0") return null;
  if (typeof record.name !== "string" || !record.name.trim()) return null;
  if (typeof record.category !== "string" || !record.category.trim()) {
    return null;
  }
  const slug = record.slug;
  if (typeof slug !== "string" || !slug.trim()) return null;
  return { slug: slug.trim() };
}
