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

export function graphqlVariablesMatch(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
): boolean {
  const expKeys = Object.keys(expected).sort();
  const actKeys = Object.keys(actual).sort();
  if (expKeys.length !== actKeys.length) return false;
  for (let i = 0; i < expKeys.length; i++) {
    if (expKeys[i] !== actKeys[i]) return false;
    if (expected[expKeys[i]!] !== actual[actKeys[i]!]) return false;
  }
  return true;
}

/** GraphQL error body a gateway returns for an unknown / wrong field set. */
export const GRAPHQL_UNKNOWN_FIELD_ERROR = {
  errors: [
    {
      message: "The query refers to a field which is not known",
    },
  ],
};
