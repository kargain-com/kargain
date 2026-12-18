/**
 * Sole owner of eRPC HTTP health wait for the Ponder deploy (ADR 0022 §h / #138).
 * Probes every commercial network the writer-transport owns until each reports OK.
 */
import {
  commercialErpcOwnedChainIds,
  ERPC_COMPOSE_SERVICE,
  ERPC_HTTP_PORT,
  ERPC_PROJECT_ID,
} from "../../lib/architecture/erpc-writer-transport.js";

/** Bound for one healthcheck attempt. */
export const ERPC_HEALTH_ATTEMPT_TIMEOUT_MS = 5_000;

/** Overall wait before the deploy refuses. */
export const ERPC_HEALTH_WAIT_TIMEOUT_MS = 90_000;

export type ErpcHealthResult =
  | { ok: true }
  | { ok: false; reason: string };

function healthUrl(chainId: number): string {
  return `http://${ERPC_COMPOSE_SERVICE}:${ERPC_HTTP_PORT}/${ERPC_PROJECT_ID}/evm/${chainId}/healthcheck?eval=any:initializedUpstreams`;
}

/**
 * Wait until every commercial eRPC network answers HTTP 200.
 * Named refuse reasons: `erpc_unreachable`, `erpc_unhealthy`, `erpc_health_timeout`.
 */
export async function waitErpcHealthy(deps?: {
  fetch?: typeof globalThis.fetch;
  chainIds?: readonly number[];
  timeoutMs?: number;
  attemptTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ErpcHealthResult> {
  const fetchFn = deps?.fetch ?? globalThis.fetch.bind(globalThis);
  const chainIds = deps?.chainIds ?? commercialErpcOwnedChainIds();
  const timeoutMs = deps?.timeoutMs ?? ERPC_HEALTH_WAIT_TIMEOUT_MS;
  const attemptTimeoutMs =
    deps?.attemptTimeoutMs ?? ERPC_HEALTH_ATTEMPT_TIMEOUT_MS;
  const now = deps?.now ?? Date.now;
  const sleep =
    deps?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const deadline = now() + timeoutMs;
  let lastReason = "erpc_unreachable";

  while (now() < deadline) {
    let allOk = true;
    for (const chainId of chainIds) {
      try {
        const res = await fetchFn(healthUrl(chainId), {
          method: "GET",
          signal: AbortSignal.timeout(attemptTimeoutMs),
        });
        if (res.status !== 200) {
          allOk = false;
          lastReason = `erpc_unhealthy chain=${chainId}`;
          break;
        }
      } catch {
        allOk = false;
        lastReason = `erpc_unreachable chain=${chainId}`;
        break;
      }
    }
    if (allOk) return { ok: true };
    if (now() >= deadline) break;
    await sleep(1_000);
  }

  return { ok: false, reason: lastReason.includes("timeout")
    ? lastReason
    : now() >= deadline
      ? `erpc_health_timeout (${lastReason})`
      : lastReason };
}
