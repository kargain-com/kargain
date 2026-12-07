import { parseKarProMetadataJson } from "../../lib/kar-pro/kar-pro-metadata";
import { readMetadataDocument } from "../../lib/storage/read-metadata-document";

export type IndexedKarProMetadata = {
  slug: string;
  locationLabel: string;
  locationPlaceId: string;
  locationCountryCode: string;
};

export const EMPTY_INDEXED_KAR_PRO_METADATA: IndexedKarProMetadata = {
  slug: "",
  locationLabel: "",
  locationPlaceId: "",
  locationCountryCode: "",
};

export async function indexKarProMetadataFromUri(
  metadataURI: string,
  namespace: number,
): Promise<IndexedKarProMetadata> {
  try {
    const text = await readMetadataDocument(metadataURI, namespace);
    if (text == null) return { ...EMPTY_INDEXED_KAR_PRO_METADATA };

    const metadata = parseKarProMetadataJson(text);
    const location = metadata?.location;
    return {
      slug: metadata?.slug ?? "",
      locationLabel: location?.label ?? "",
      locationPlaceId: location?.placeId ?? "",
      locationCountryCode: location?.countryCode ?? "",
    };
  } catch {
    return { ...EMPTY_INDEXED_KAR_PRO_METADATA };
  }
}
