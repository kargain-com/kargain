/**
 * Injected-fetch fail instruments for probeErpcEndToEnd verdicts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcRpcUrl,
} from "../lib/architecture/erpc-writer-transport.ts";
import { commercialIndexFromBlock } from "../scripts/lib/ponder-env.ts";
import {
  classifyErpcCauseTree,
  collectErpcCauseCodes,
  findUpstreamsExhausted,
  ponderRpcProbeVerdictRefusesDeploy,
  probeErpcEndToEnd,
} from "../scripts/lib/ponder-rpc-probe.ts";
import {
  providerFixtureErpcBudgetExhausted,
  providerFixtureErpcMissingHistoryCauses,
  providerFixtureErpcUpstreamUnreachable,
} from "./fixtures/providers/index.ts";

/**
 * eRPC `NewErrFailsafeRetryExceeded` wire shape around ErrUpstreamsExhausted
 * (common/errors.go / http_server.go) — present once the network retry loop
 * has retried (pinned defaults: maxAttempts 3).
 */
function wrapFailsafeRetryExceeded(
  exhaustedData: Record<string, unknown>,
): Record<string, unknown> {
  return {
    code: "ErrFailsafeRetryExceeded",
    message: "exhausted retry budget",
    details: { maxAttempts: 3 },
    cause: exhaustedData,
  };
}

const CHAIN = 11155111;
const START = commercialIndexFromBlock(CHAIN);
const WINDOW = commercialErpcGetLogsMaxAllowedRange(CHAIN);
const ERPC_URL = commercialErpcRpcUrl(CHAIN);

type RpcHandler = (method: string, params: unknown[]) => {
  httpStatus?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

function makeFetch(handlers: Record<string, RpcHandler>): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      method: string;
      params: unknown[];
    };
    const handler = handlers[url];
    if (!handler) {
      return new Response(JSON.stringify({ error: { message: "unknown url" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    const out = handler(body.method, body.params ?? []);
    return new Response(
      JSON.stringify(
        out.error
          ? { jsonrpc: "2.0", id: 1, error: out.error }
          : { jsonrpc: "2.0", id: 1, result: out.result },
      ),
      {
        status: out.httpStatus ?? 200,
        headers: { "content-type": "application/json" },
      },
    );
  };
}

function makeThrowingFetch(message: string): typeof fetch {
  return async () => {
    throw new Error(message);
  };
}

function happyHandler(overrides?: {
  chainIdHex?: string;
  blockNumberHex?: string;
  logs?: unknown;
  getLogsError?: { code?: number; message?: string; data?: unknown };
  getLogsStatus?: number;
  blockNull?: boolean;
  blockError?: { code?: number; message?: string; data?: unknown };
  chainError?: { code?: number; message?: string; data?: unknown };
}): RpcHandler {
  return (method, params) => {
    if (method === "eth_chainId") {
      if (overrides?.chainError) {
        return { error: overrides.chainError };
      }
      return { result: overrides?.chainIdHex ?? `0x${CHAIN.toString(16)}` };
    }
    if (method === "eth_getBlockByNumber") {
      if (overrides?.blockError) return { error: overrides.blockError };
      if (overrides?.blockNull) return { result: null };
      return {
        result: {
          number: overrides?.blockNumberHex ?? `0x${START.toString(16)}`,
        },
      };
    }
    if (method === "eth_getLogs") {
      const filter = params[0] as { address?: unknown };
      assert.ok(Array.isArray(filter.address), "probe must pass address array");
      assert.ok(
        (filter.address as unknown[]).length >= 3,
        "probe must include all registry addresses",
      );
      if (overrides?.getLogsError) {
        return {
          httpStatus: overrides.getLogsStatus,
          error: overrides.getLogsError,
        };
      }
      return {
        result:
          overrides?.logs ??
          [
            {
              address: "0x1ffdec27d14567b34548ba63269c0745227f1949",
              logIndex: "0x0",
            },
          ],
      };
    }
    return { error: { message: `unexpected ${method}` } };
  };
}

describe("ponder-rpc-probe (eRPC end-to-end)", () => {
  it("verdict ok when chain, history, and non-empty window succeed", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({ [ERPC_URL]: happyHandler() }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.providers[0]?.verdict, "ok");
    assert.equal(result.providers[0]?.url, ERPC_URL);
    assert.ok(result.addresses.length >= 3);
    assert.equal(result.startBlock, START);
    assert.equal(result.window, WINDOW);
  });

  it("verdict chain_mismatch", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({ chainIdHex: "0x1" }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "chain_mismatch");
  });

  it("verdict history_pruned when start block is null", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({ blockNull: true }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "history_pruned");
  });

  it("verdict window_rejected on explicit range error", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          getLogsError: {
            code: -32012,
            message: "getLogs request exceeded max allowed range",
          },
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "window_rejected");
  });

  it("verdict rate_limited on HTTP 429", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          getLogsStatus: 429,
          getLogsError: { message: "Too Many Requests" },
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "rate_limited");
  });

  it("verdict history_pruned when getLogs message names prune", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          getLogsError: { message: "historical state is pruned" },
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "history_pruned");
  });

  it("verdict budget_exhausted when any asked upstream hit a budget rule (18 Dec + below-floor)", async () => {
    const err = providerFixtureErpcBudgetExhausted.error;
    assert.equal(
      (err.data as { causes?: unknown }).causes,
      undefined,
      "recorded fixture must use BaseError cause tree, not data.causes",
    );
    const codes = collectErpcCauseCodes(err.data);
    assert.ok(codes.includes("ErrUpstreamRateLimitRuleExceeded"));
    assert.ok(
      codes.includes("ErrUpstreamBlockUnavailable"),
      "18 Dec fixture must also carry a below-floor cause",
    );
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          blockError: err,
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "budget_exhausted");
    assert.equal(ponderRpcProbeVerdictRefusesDeploy("budget_exhausted"), true);
    assert.equal(ponderRpcProbeVerdictRefusesDeploy("rate_limited"), false);
  });

  it("verdict history_pruned only when every asked upstream answered missing / below-floor", async () => {
    const err = providerFixtureErpcMissingHistoryCauses.error;
    assert.equal(
      (err.data as { causes?: unknown }).causes,
      undefined,
      "recorded fixture must use BaseError cause tree, not data.causes",
    );
    assert.ok(
      collectErpcCauseCodes(err.data).includes("ErrUpstreamBlockUnavailable"),
    );
    assert.ok(
      !collectErpcCauseCodes(err.data).some((c) =>
        /ErrEndpointTransportFailure/i.test(c),
      ),
      "pure missing fixture must not include transport failures",
    );
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          blockError: err,
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "history_pruned");
  });

  it("verdict unreachable when a history peer fails on transport (not history_pruned)", async () => {
    const err = providerFixtureErpcUpstreamUnreachable.error;
    assert.ok(
      collectErpcCauseCodes(err.data).some((c) =>
        /ErrEndpointTransportFailure/i.test(c),
      ),
    );
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          blockError: err,
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "unreachable");
    assert.notEqual(result.providers[0]?.verdict, "history_pruned");
  });

  it("same three verdicts when ErrUpstreamsExhausted is wrapped in ErrFailsafeRetryExceeded", async () => {
    const cases: {
      name: string;
      data: Record<string, unknown>;
      verdict: "budget_exhausted" | "history_pruned" | "unreachable";
    }[] = [
      {
        name: "budget",
        data: providerFixtureErpcBudgetExhausted.error.data,
        verdict: "budget_exhausted",
      },
      {
        name: "missing",
        data: providerFixtureErpcMissingHistoryCauses.error.data,
        verdict: "history_pruned",
      },
      {
        name: "unreachable",
        data: providerFixtureErpcUpstreamUnreachable.error.data,
        verdict: "unreachable",
      },
    ];
    for (const c of cases) {
      assert.equal(
        findUpstreamsExhausted(c.data)?.code,
        "ErrUpstreamsExhausted",
        `${c.name}: recorded body is ErrUpstreamsExhausted at top`,
      );
      const wrapped = wrapFailsafeRetryExceeded(c.data);
      assert.equal(
        findUpstreamsExhausted(wrapped)?.code,
        "ErrUpstreamsExhausted",
        `${c.name}: findUpstreamsExhausted must pierce FailsafeRetry`,
      );
      assert.equal(
        classifyErpcCauseTree(wrapped, "rate-limit exceeded"),
        c.verdict,
        `${c.name}: wrapped tree`,
      );
      const result = await probeErpcEndToEnd(CHAIN, {
        fetch: makeFetch({
          [ERPC_URL]: happyHandler({
            blockError: {
              code: -32603,
              message: "exhausted retry budget",
              data: wrapped,
            },
          }),
        }),
      });
      assert.equal(result.ok, false, c.name);
      assert.equal(
        result.providers[0]?.verdict,
        c.verdict,
        `${c.name}: probe through FailsafeRetry wrapper`,
      );
    }
  });

  it("verdict history_pruned on SummarizeCauses unsynced / not synced (all missing leaves)", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          blockError: {
            code: -32603,
            message: "all upstream attempts failed (1 upstream not synced)",
            data: {
              code: "ErrUpstreamsExhausted",
              message: "all upstream attempts failed (1 upstream not synced)",
              cause: [
                {
                  code: "ErrUpstreamBlockUnavailable",
                  message: "upstream does not have the requested block yet",
                },
              ],
            },
          },
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "history_pruned");
  });

  it("verdict rpc_error for unrecognized provider errors", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({
          getLogsError: { message: "Apikey not found" },
        }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "rpc_error");
    assert.match(result.providers[0]?.detail ?? "", /Apikey not found/);
  });

  it("verdict unreachable on network failure", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeThrowingFetch("fetch failed"),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "unreachable");
    assert.match(result.providers[0]?.detail ?? "", /fetch failed/);
  });

  it("verdict empty_reference when logs are empty", async () => {
    const result = await probeErpcEndToEnd(CHAIN, {
      fetch: makeFetch({
        [ERPC_URL]: happyHandler({ logs: [] }),
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.providers[0]?.verdict, "empty_reference");
  });
});
