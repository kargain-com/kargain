/**
 * Sole owner of writer-facing commercial eRPC transport facts (ADR 0022 §f/§g).
 * The Ponder writer and the eRPC TypeScript config both import this module.
 * Upstream lists, floors, budgets, score multipliers, and cache stay outside
 * the writer's import closure — a provider change never moves the indexing identity.
 */

// Relative import: eRPC's esbuild has no `@/` paths (common/compiler.go).
import { commercialEip155Ids } from "../web3/commercial-active";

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

/** Internal URL the commercial writer uses for one chain. */
export function commercialErpcRpcUrl(chainId: number): string {
  if (!commercialEip155Ids().some((id) => id === chainId)) {
    throw new Error(
      `commercialErpcRpcUrl: ${chainId} is not a commercial EVM chain id`,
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
