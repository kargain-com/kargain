/**
 * Today's pending-URI reader and capture-health bound to the ADR 0021 reader port.
 */

import { summarizePendingCaptureHealth } from "@/lib/metadata-capture/pending-capture-health";
import { listPendingUris } from "@/lib/metadata-capture/pending-uris";

import type { UriBecameReaderPort } from "./metadata-capture-uri-became-port.ts";

export const productUriBecameReader: UriBecameReaderPort = {
  listPendingUris,
  summarizeHealth: summarizePendingCaptureHealth,
};
