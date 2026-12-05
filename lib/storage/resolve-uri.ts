import { arUriToHttp } from "@/lib/storage/ar-gateway";

/**
 * Map `ar://` URIs to HTTP gateway URLs for rendering.
 * `namespace` is the commercial namespace where the URI was written
 * (the record's own `chainId`) — never a default pin.
 */
export function resolveUri(uri: string, namespace: number): string {
  const u = uri.trim();
  if (!u) return u;
  if (u.startsWith("ar://")) {
    return arUriToHttp(u, namespace) ?? u;
  }
  if (/^https?:\/\//i.test(u)) return u;
  return u;
}

/** Normalize a stored id or URI to `ar://{txId}`. */
export function toArUri(ref: string): string {
  const t = ref.trim();
  if (!t) return t;
  if (t.startsWith("ar://")) return t;
  return `ar://${t}`;
}
