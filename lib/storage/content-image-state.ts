import { gatewayUrlsForMedia } from "@/lib/storage/ar-gateway";
import type { MediaReference } from "@/lib/storage/media-reference";

/**
 * Pure gateway-index machine for ContentImage. Product UI owns rendering;
 * tests assert advancement and unavailable without a DOM harness.
 */

export type ContentImagePhase =
  | { kind: "absent" }
  | { kind: "loading"; url: string; index: number; urls: readonly string[] }
  | { kind: "unavailable" };

export function contentImageInitialPhase(
  reference: MediaReference,
): ContentImagePhase {
  if (reference.kind !== "arweave") return { kind: "absent" };
  const urls = gatewayUrlsForMedia(reference);
  if (urls.length === 0) return { kind: "unavailable" };
  return { kind: "loading", url: urls[0]!, index: 0, urls };
}

/** Advance after a load error; unavailable when every gateway has failed. */
export function contentImageAfterError(
  phase: ContentImagePhase,
): ContentImagePhase {
  if (phase.kind !== "loading") return { kind: "unavailable" };
  const next = phase.index + 1;
  if (next >= phase.urls.length) return { kind: "unavailable" };
  return {
    kind: "loading",
    url: phase.urls[next]!,
    index: next,
    urls: phase.urls,
  };
}
