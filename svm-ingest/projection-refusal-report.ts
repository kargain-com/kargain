/**
 * Report sale-owner projection refusals (ADR 0027). A refusal never stops
 * the service and is not written to kargain_svm_raw.ingest_refusal.
 */

import type { ProjectionSaleOwnerRefusal } from "../lib/svm/project-raw-to-projection.js";

export function reportProjectionSaleOwnerRefusals(
  refusals: readonly ProjectionSaleOwnerRefusal[],
): void {
  for (const refusal of refusals) {
    console.error(
      `svm-ingest projection refusal: eventId=${refusal.eventId} cause=${refusal.cause}`,
    );
  }
}
