/**
 * Stand GraphQL query strings and matching helpers.
 * Fixtures own the request they answered; probes send that request — this
 * module does not assign a query onto recorded routes.
 */

/** Current ADR §c capture query (no signatureType / data.size). */
export const STAND_CAPTURE_GRAPHQL_QUERY = `query MetadataItem($id: ID!) {
  transaction(id: $id) {
    id
    signature
    anchor
    recipient
    tags { name value }
    owner { key }
  }
}`;

/**
 * Pre-fix GraphQL query that asked for signatureType and data.size.
 * Stamped on fixtures that answered that query and cannot be re-recorded.
 */
export const LEGACY_CAPTURE_GRAPHQL_QUERY = `query MetadataItem($id: ID!) {
  transaction(id: $id) {
    id
    signature
    signatureType
    anchor
    recipient
    tags { name value }
    owner { key }
    data { size }
  }
}`;

/** Plant: product query that drops `signature` (must not receive the recorded header). */
export const STAND_GRAPHQL_QUERY_WITHOUT_SIGNATURE = `query MetadataItem($id: ID!) {
  transaction(id: $id) {
    id
    anchor
    recipient
    tags { name value }
    owner { key }
  }
}`;

export function normalizeGraphqlQuery(query: string): string {
  return query.replace(/\s+/g, " ").trim();
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonDeepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao).sort();
  const other = Object.keys(bo).sort();
  if (keys.length !== other.length) return false;
  return keys.every((k, i) => k === other[i] && jsonDeepEqual(ao[k], bo[k]));
}

/** Variables match by deep equality (nested `tags` filters included). */
export function graphqlVariablesMatch(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
): boolean {
  return jsonDeepEqual(expected, actual);
}

/** GraphQL error body a gateway returns for an unknown / wrong field set. */
export const GRAPHQL_UNKNOWN_FIELD_ERROR = {
  errors: [
    {
      message: "The query refers to a field which is not known",
    },
  ],
};
