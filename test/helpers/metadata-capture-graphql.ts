/**
 * Stand-local capture GraphQL query (ADR 0020 §c header fields).
 * Independent of lib/metadata-capture — must stay field-aligned with the
 * product's GRAPHQL_QUERY so recorded answers are asked for faithfully.
 */

/** ADR §c: id, signature, anchor, recipient, tags, owner.key — no signatureType/size. */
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
