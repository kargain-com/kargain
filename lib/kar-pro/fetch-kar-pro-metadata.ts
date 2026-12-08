import type { PlaceSelection } from "@/lib/geo/place-selection";
import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import { readMetadataDocument } from "@/lib/storage/read-metadata-document";

export type KarProProfileMetadata = {
  slug?: string;
  description?: string;
  website?: string;
  location?: PlaceSelection;
};

export async function fetchKarProMetadata(
  metadataURI: string,
  namespace: number,
): Promise<KarProProfileMetadata | null> {
  const text = await readMetadataDocument(metadataURI, namespace, {
    next: { revalidate: 300 },
  });
  if (text == null) return null;

  try {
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
