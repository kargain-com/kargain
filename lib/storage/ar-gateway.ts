import {
  storageNamespaceRow,
  storageServiceRow,
  type StorageServiceId,
} from "@/lib/storage/storage-service-rows";

/**
 * Gateways follow the record's service row (ADR 0017 Decision 7).
 * Env override keeps working; empty trimmed public env does not hide ARWEAVE_GATEWAY.
 */

function firstNonEmpty(...values: Array<string | undefined>): string | null {
  for (const v of values) {
    if (v == null) continue;
    const t = v.trim();
    if (t.length > 0) return t;
  }
  return null;
}

export function arweaveGatewayOverride(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = firstNonEmpty(
    env.NEXT_PUBLIC_ARWEAVE_GATEWAY,
    env.ARWEAVE_GATEWAY,
  );
  if (override == null) return null;
  return override.replace(/\/$/, "");
}

export function readGatewaysForNamespace(namespace: number): string[] {
  const override = arweaveGatewayOverride();
  if (override != null) return [override];

  const row = storageNamespaceRow(namespace);
  if (row != null) {
    return [...storageServiceRow(row.serviceId).readGateways].map((g) =>
      g.replace(/\/$/, ""),
    );
  }
  return [];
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
 * `ar://` → HTTP. Requires the commercial namespace where the URI was written.
 * No default-pin overload — callers must pass the namespace (ADR Decision 7).
 */
export function arUriToHttp(uri: string, namespace: number): string | null {
  const u = uri.trim();
  if (!u.startsWith("ar://")) return null;
  const gateway = arweaveGatewayForNamespace(namespace);
  if (gateway == null) return null;
  return `${gateway}/${u.slice("ar://".length)}`;
}
