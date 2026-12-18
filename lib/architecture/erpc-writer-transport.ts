/**
 * Sole owner of writer-facing commercial eRPC transport facts (ADR 0022 §f/§g).
 * Data only — no imports. The Ponder writer and the eRPC TypeScript config both
 * read this module. Upstream lists, floors, budgets, and cache stay outside.
 *
 * Agreement with `commercialEip155Ids()` is a policy test, not a runtime import
 * (so eRPC’s bundler never pulls the network registry / indexing identity).
 * The writer (`scripts/lib/ponder-env.ts`) validates chain ids against the
 * registry on its own side when resolving commercial transport.
 */

/** Compose service name on the internal kargain network. */
export const ERPC_COMPOSE_SERVICE = "erpc" as const;

/** eRPC HTTP listen port inside Compose. */
export const ERPC_HTTP_PORT = 4000 as const;

/** eRPC project id used in the request path `/<project>/evm/<chainId>`. */
export const ERPC_PROJECT_ID = "main" as const;

/**
 * Network `getLogsMaxAllowedRange` per commercial EVM chain — also Ponder's
 * `ethGetLogsBlockRange`. Sized from probe-admitted upstream windows
 * (ADR 0022 Context 4).
 */
const GET_LOGS_MAX_ALLOWED_RANGE: Readonly<Record<number, number>> = {
  84532: 10_000,
  11155111: 1_000,
};

/** Chain ids this owner carries (must match `commercialEip155Ids()` — policy). */
export function commercialErpcOwnedChainIds(): number[] {
  return Object.keys(GET_LOGS_MAX_ALLOWED_RANGE)
    .map((k) => Number(k))
    .sort((a, b) => a - b);
}

/** Internal URL the commercial writer uses for one chain. */
export function commercialErpcRpcUrl(chainId: number): string {
  if (!(chainId in GET_LOGS_MAX_ALLOWED_RANGE)) {
    throw new Error(
      `commercialErpcRpcUrl: ${chainId} is not in the erpc-writer-transport chain set`,
    );
  }
  return `http://${ERPC_COMPOSE_SERVICE}:${ERPC_HTTP_PORT}/${ERPC_PROJECT_ID}/evm/${chainId}`;
}

/** Writer `ethGetLogsBlockRange` / eRPC network `getLogsMaxAllowedRange`. */
export function commercialErpcGetLogsMaxAllowedRange(chainId: number): number {
  const range = GET_LOGS_MAX_ALLOWED_RANGE[chainId];
  if (range == null) {
    throw new Error(
      `commercialErpcGetLogsMaxAllowedRange: no range for chain ${chainId}`,
    );
  }
  return range;
}
