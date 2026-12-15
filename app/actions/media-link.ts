"use server";

import { resolveMediaLinkHref } from "@/lib/storage/media-link";
import type { MediaReference } from "@/lib/storage/media-reference";

/** Server probe for {@link MediaLink} — avoids browser CORS on gateways. */
export async function resolveMediaLinkAction(
  ref: MediaReference,
): Promise<string | null> {
  return resolveMediaLinkHref(ref);
}
