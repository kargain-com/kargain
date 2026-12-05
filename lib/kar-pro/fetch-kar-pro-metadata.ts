import type { PlaceSelection } from "@/lib/geo/place-selection";
import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import { arUriToHttp } from "@/lib/storage/ar-gateway";

export type KarProProfileMetadata = {
  slug?: string;
  description?: string;
  website?: string;
  location?: PlaceSelection;
};

function metadataUriToHttp(uri: string, namespace: number): string | null {
  const trimmed = uri.trim();
  if (trimmed.startsWith("ar://")) {
    return arUriToHttp(trimmed, namespace);
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return null;
}

export async function fetchKarProMetadata(
  metadataURI: string,
  namespace: number,
): Promise<KarProProfileMetadata | null> {
  const url = metadataUriToHttp(metadataURI, namespace);
  if (!url) return null;

  try {
    const res = await fetch(url, { next: { revalidate: 300 } });
    if (!res.ok) return null;
    const text = await res.text();
    const parsed = parseKarProMetadataJson(text);
    if (!parsed) return null;
    const result: KarProProfileMetadata = {};
    if (parsed.slug) result.slug = parsed.slug;
    if (parsed.description) result.description = parsed.description;
    if (parsed.website) result.website = parsed.website;
    if (parsed.location) result.location = parsed.location;
    return result;
  } catch {
    return null;
  }
}
