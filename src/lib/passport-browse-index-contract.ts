/**
 * Contract: every passport index in ponder.schema.ts must match a browse
 * predicate/order key. Pure data — no Ponder schema import (tests + docs).
 *
 * Document fields (make, model, year, …) are no longer columns of `passport`
 * (ADR 0020 §a); browse reads them through the `kargain_metadata` join, so the
 * indexes on them live in `lib/metadata-capture/schema.ts`.
 *
 * `column` values are **JS schema field names** as used by Drizzle. Ponder 0.16
 * stores those fields as **snake_case physical columns**. Raw SQL must use
 * physical names; do not read this contract as information_schema column names.
 */

type BrowseIndexForm = "column" | "lower";

export const PASSPORT_BROWSE_INDEXES: readonly {
  schemaKey: string;
  form: BrowseIndexForm;
  column: string;
  serves: string;
}[] = [
  {
    schemaKey: "statusIdx",
    form: "column",
    column: "status",
    serves: "eq(passport.status) / statusCounts groupBy (verifiedFirst uses CASE, not this btree)",
  },
];

/** Indexes on `kargain_metadata.passport_document` that serve browse and vinCheck. */
export const PASSPORT_DOCUMENT_BROWSE_INDEXES: readonly {
  indexName: string;
  form: BrowseIndexForm;
  column: string;
  serves: string;
}[] = [
  {
    indexName: "passport_document_make_lower_idx",
    form: "lower",
    column: "make",
    serves: "lower(make) = ? (buildBrowseFilterConditions)",
  },
  {
    indexName: "passport_document_vin_idx",
    form: "column",
    column: "vin",
    serves: "vin = ? and the vinCheck duplicate probe",
  },
];

/**
 * Document predicates with no btree today: they read the joined select alias
 * (typed column or `fields` jsonb). Adding an index is an additive change to the
 * capture store DDL.
 */
export const PASSPORT_DOCUMENT_UNINDEXED_BROWSE = [
  "model",
  "year",
  "mileageKm",
  "locationPlaceId",
  "fuelType",
  "bodyType",
  "transmission",
  "condition",
  "vehicleType",
] as const;

/** Passport filters with leading-wildcard ILIKE — no btree index. */
export const PASSPORT_BROWSE_UNINDEXED_ILIKE = ["colour", "search"] as const;
