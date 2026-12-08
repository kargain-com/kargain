import { readBodyWithCap } from "@/lib/http/read-body-with-cap";
import { arUriToHttp } from "@/lib/storage/ar-gateway";

export const METADATA_DOCUMENT_TIMEOUT_MS = 5_000;
export const METADATA_DOCUMENT_MAX_BYTES = 65_536;

export type ReadMetadataDocumentOptions = {
  next?: { revalidate: number };
};

/**
 * Sole owner that reads a metadata document: `ar://` only, through the
 * storage gateway for `namespace`, with a whole-read time limit and a
 * streamed body size limit. Returns the document text or null.
 */
export async function readMetadataDocument(
  uri: string,
  namespace: number,
  options?: ReadMetadataDocumentOptions,
): Promise<string | null> {
  const url = arUriToHttp(uri, namespace);
  if (url == null) return null;

  try {
    const init: RequestInit & { next?: { revalidate: number } } = {
      signal: AbortSignal.timeout(METADATA_DOCUMENT_TIMEOUT_MS),
    };
    if (options?.next != null) {
      init.next = options.next;
    }

    const res = await fetch(url, init);
    if (!res.ok) return null;

    return await readBodyWithCap(res, METADATA_DOCUMENT_MAX_BYTES);
  } catch {
    return null;
  }
}
