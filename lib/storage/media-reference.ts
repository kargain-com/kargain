import { storageNamespaceRow } from "@/lib/storage/storage-service-rows";

/**
 * One stored media reference: an Arweave item (namespace + id) or a named absence.
 * Callers carry this value, not a URL. Namespace is the record's own commercial
 * namespace — required, never defaulted.
 */

export type MediaAbsenceReason = "empty" | "unsupported_form" | "no_storage_row";

export type MediaReference =
  | { kind: "arweave"; namespace: number; id: string }
  | { kind: "absent"; reason: MediaAbsenceReason };

/** Arweave transaction / data-item id (base64url, 43 chars). */
export const MEDIA_ARWEAVE_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export const MEDIA_UNAVAILABLE_COPY = "Media unavailable";

/**
 * Parse a stored photo / evidence / metadata string into a typed reference.
 * Accepted Arweave forms: `ar://` + 43-char id, or a bare 43-char id.
 * `http(s)` and other forms are `unsupported_form`.
 */
export function parseMediaReference(
  raw: string,
  namespace: number,
): MediaReference {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "absent", reason: "empty" };

  let id: string | null = null;
  if (trimmed.startsWith("ar://")) {
    const body = trimmed.slice("ar://".length);
    if (MEDIA_ARWEAVE_ID_RE.test(body)) id = body;
  } else if (MEDIA_ARWEAVE_ID_RE.test(trimmed)) {
    id = trimmed;
  }

  if (id == null) return { kind: "absent", reason: "unsupported_form" };

  if (storageNamespaceRow(namespace) == null) {
    return { kind: "absent", reason: "no_storage_row" };
  }

  return { kind: "arweave", namespace, id };
}

/** True when the reference names an Arweave item (gateways may still fail). */
export function isArweaveMedia(
  ref: MediaReference | null | undefined,
): ref is Extract<MediaReference, { kind: "arweave" }> {
  return ref != null && ref.kind === "arweave";
}

/**
 * Sole identity string for a media reference. Components key state on this —
 * never invent placeholder namespace / id / reason for the other arm.
 */
export function mediaReferenceKey(ref: MediaReference): string {
  if (ref.kind === "arweave") {
    return `ar:${ref.namespace}:${ref.id}`;
  }
  return `abs:${ref.reason}`;
}
