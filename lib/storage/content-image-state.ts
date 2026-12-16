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

/**
 * Derive the display phase from the reference and the current gateway index.
 * A new reference always starts at index 0 — never keeps a previous URL.
 */
export function contentImagePhaseAt(
  reference: MediaReference,
  gatewayIndex: number,
): ContentImagePhase {
  if (reference.kind !== "arweave") return { kind: "absent" };
  const urls = gatewayUrlsForMedia(reference);
  if (urls.length === 0) return { kind: "unavailable" };
  if (gatewayIndex < 0 || gatewayIndex >= urls.length) {
    return { kind: "unavailable" };
  }
  return {
    kind: "loading",
    url: urls[gatewayIndex]!,
    index: gatewayIndex,
    urls,
  };
}

/**
 * Sole transition after a load error: next gateway, or unavailable when every
 * gateway has failed. ContentImage must call this — no parallel path in the UI.
 */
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
