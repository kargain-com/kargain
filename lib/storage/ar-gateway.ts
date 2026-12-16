import type { MediaReference } from "@/lib/storage/media-reference";
import { parseMediaReference } from "@/lib/storage/media-reference";
import {
  storageNamespaceRow,
  storageServiceRow,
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

/**
 * `ar://` → first row gateway HTTP URL. Sole remaining single-URL path —
 * used only by {@link readMetadataDocument} until #136 deletes it.
 */
export function arUriToHttp(uri: string, namespace: number): string | null {
  const ref = parseMediaReference(uri, namespace);
  return gatewayUrlsForMedia(ref)[0] ?? null;
}
