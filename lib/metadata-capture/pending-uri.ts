/**
 * Pending URI vocabulary shared by capture discovery and indexer status.
 * Kept free of the capture world so Ponder readers can import it.
 */

export type DocumentKind = "passport" | "kar_pro";

export type PendingUri = {
  kind: DocumentKind;
  namespace: number;
  uri: string;
  /**
   * Unix seconds from the indexed row when the URI became current
   * (`last_metadata_change_at` for passports and the SVM projection).
   * Always `null` for verifier URIs until the indexer records that time
   * (no column today; `joined_at` is stake join, not URI current).
   */
  becameCurrentAtSec: number | null;
};

/** Accepted URI form — ar:// + 43-character base64url id. */
export const AR_ID_RE = /^ar:\/\/[A-Za-z0-9_-]{43}$/;

export function arIdFromUri(uri: string): string | null {
  const t = uri.trim();
  if (!AR_ID_RE.test(t)) return null;
  return t.slice("ar://".length);
}
