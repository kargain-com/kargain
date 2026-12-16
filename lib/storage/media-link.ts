import { gatewayUrlsForMedia } from "@/lib/storage/ar-gateway";
import type { MediaReference } from "@/lib/storage/media-reference";

/**
 * Sole owner that resolves an href for a media reference: the first row
 * gateway that answers for the item within a per-attempt timeout.
 */

export const MEDIA_LINK_ATTEMPT_TIMEOUT_MS = 5_000;

export type ResolveMediaLinkOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
};

/**
 * Probe an ordered list of gateway item URLs. Returns the first that answers
 * with an OK status, or null when every attempt fails / times out.
 */
export async function resolveGatewayUrlSequence(
  urls: readonly string[],
  options?: ResolveMediaLinkOptions,
): Promise<string | null> {
  if (urls.length === 0) return null;

  const fetchImpl = options?.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options?.timeoutMs ?? MEDIA_LINK_ATTEMPT_TIMEOUT_MS;

  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });
      void res.body?.cancel();
      if (res.ok) return url;
    } catch {
      // Timeout or network — try the next gateway.
    }
  }
  return null;
}

/**
 * Probe each row gateway in order. Returns the first URL that answers with
 * an OK status, or null when every attempt fails / times out or the reference
 * is an absence.
 */
export async function resolveMediaLinkHref(
  ref: MediaReference,
  options?: ResolveMediaLinkOptions,
): Promise<string | null> {
  return resolveGatewayUrlSequence(gatewayUrlsForMedia(ref), options);
}
