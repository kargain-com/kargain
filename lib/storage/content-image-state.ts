import { gatewayUrlsForMedia } from "@/lib/storage/ar-gateway";
import type { MediaReference } from "@/lib/storage/media-reference";

/**
 * Pure phase machine for ContentImage. Product UI stores and renders the phase
 * the owner returns — no parallel index mapping. Tests drive the same calls.
 */

export type ContentImagePhase =
  | { kind: "absent" }
  | { kind: "loading"; url: string; index: number; urls: readonly string[] }
  | { kind: "unavailable" };

/**
 * Initial phase for a reference (first row gateway, or absent / unavailable).
 * A new reference always starts here — never keeps a previous URL.
 */
export function contentImagePhaseAt(
  reference: MediaReference,
): ContentImagePhase {
  if (reference.kind !== "arweave") return { kind: "absent" };
  const urls = gatewayUrlsForMedia(reference);
  if (urls.length === 0) return { kind: "unavailable" };
  return {
    kind: "loading",
    url: urls[0]!,
    index: 0,
    urls,
  };
}

/**
 * Sole transition after a load error: next gateway, or unavailable when every
 * gateway has failed. ContentImage stores and renders this return value as-is.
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
