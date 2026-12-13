/**
 * `/consignments` browse parse + status-count fold.
 * Pure parse/bounds: `lib/marketplace/consignment-browse-filters.ts`.
 * SQL (passport entity join, price, sort): `passport-entity-browse-sql.ts`.
 */

export {
  parseConsignmentBrowseFilters,
  resolveFilterBoundsUsd1e8,
  splitCsvFilter,
  type ConsignmentBrowseFilters,
  type PriceBoundsUsd1e8,
} from "../../lib/marketplace/consignment-browse-filters";

export function emptyStatusCounts(): {
  UNVERIFIED: number;
  VERIFIED: number;
  DISPUTED: number;
} {
  return { UNVERIFIED: 0, VERIFIED: 0, DISPUTED: 0 };
}

export function foldStatusCounts(
  rows: Array<{ status: string | null; total: number | bigint | string }>,
): { UNVERIFIED: number; VERIFIED: number; DISPUTED: number } {
  const statusCounts = emptyStatusCounts();
  for (const row of rows) {
    const status = row.status ?? "UNVERIFIED";
    if (status in statusCounts) {
      statusCounts[status as keyof typeof statusCounts] += Number(row.total);
    }
  }
  return statusCounts;
}
