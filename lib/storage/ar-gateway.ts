import type { MediaReference } from "@/lib/storage/media-reference";
import { parseMediaReference } from "@/lib/storage/media-reference";
import {
  storageNamespaceRow,
  storageServiceRow,
  type StorageServiceId,
} from "@/lib/storage/storage-service-rows";

/**
 * Gateways follow the record's service row (ADR 0017 Decision 7).
 * Storage rows are the only source of read gateways — no env override.
 */

export function readGatewaysForNamespace(namespace: number): string[] {
  const row = storageNamespaceRow(namespace);
  if (row == null) return [];
  return [...storageServiceRow(row.serviceId).readGateways].map((g) =>
    g.replace(/\/$/, ""),
  );
}

export function arweaveGatewayForNamespace(namespace: number): string | null {
  const gateways = readGatewaysForNamespace(namespace);
  return gateways[0] ?? null;
}

export function serviceIdForNamespace(
  namespace: number,
): StorageServiceId | null {
  return storageNamespaceRow(namespace)?.serviceId ?? null;
}

/**
 * Ordered HTTP URLs for an Arweave media item (row gateway order).
 * Empty when the reference is an absence.
 */
export function gatewayUrlsForMedia(ref: MediaReference): string[] {
  if (ref.kind !== "arweave") return [];
  return readGatewaysForNamespace(ref.namespace).map(
    (gateway) => `${gateway}/${ref.id}`,
  );
}

/** First row gateway URL, or null. Used by edit thumbs and metadata-document read. */
export function firstGatewayUrlForMedia(ref: MediaReference): string | null {
  return gatewayUrlsForMedia(ref)[0] ?? null;
}

/**
 * `ar://` → first row gateway HTTP URL. Requires the commercial namespace where
 * the URI was written. No default pin. Prefer {@link gatewayUrlsForMedia} for
 * ordered fallback; this keeps the single-URL contract for metadata-document read.
 */
export function arUriToHttp(uri: string, namespace: number): string | null {
  const ref = parseMediaReference(uri, namespace);
  return firstGatewayUrlForMedia(ref);
}
