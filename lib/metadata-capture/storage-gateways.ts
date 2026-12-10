/**
 * Capture reads gateways only from the storage row (ADR 0020 §c).
 * Never the ARWEAVE_GATEWAY / NEXT_PUBLIC_ARWEAVE_GATEWAY override.
 */

import {
  storageNamespaceRow,
  storageServiceRow,
} from "@/lib/storage/storage-service-rows";

export function captureReadGatewaysForNamespace(
  namespace: number,
): string[] {
  const row = storageNamespaceRow(namespace);
  if (row == null) return [];
  return [...storageServiceRow(row.serviceId).readGateways].map((g) =>
    g.replace(/\/$/, ""),
  );
}
