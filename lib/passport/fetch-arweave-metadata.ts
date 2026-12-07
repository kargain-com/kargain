export type { PassportMetadata } from "@/lib/passport/metadata-schema";
export { parseMetadataJson } from "@/lib/passport/parse-metadata-json";

import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";
import type { PassportMetadata } from "@/lib/passport/metadata-schema";
import { readMetadataDocument } from "@/lib/storage/read-metadata-document";

export type FetchArweaveMetadataResult =
  | { ok: true; metadata: PassportMetadata }
  | { ok: false };

export async function fetchArweaveMetadata(
  tokenUri: string,
  chainId: number,
): Promise<FetchArweaveMetadataResult> {
  const text = await readMetadataDocument(tokenUri, chainId, {
    next: { revalidate: 300 },
  });
  if (text == null) return { ok: false };

  try {
    const json: unknown = JSON.parse(text);
    const metadata = parseMetadataJson(json);
    if (!metadata) return { ok: false };
    return { ok: true, metadata };
  } catch {
    return { ok: false };
  }
}
