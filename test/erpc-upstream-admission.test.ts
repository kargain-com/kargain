/**
 * ADR 0022 §b / #144: probe admission from the eRPC upstream table on
 * recorded fixtures (ok, explicit refuse, null, empty).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ErpcConfigTable } from "../lib/architecture/erpc-upstream-config.ts";
import {
  parseEarliestAvailableFloor,
  ponderRpcProbeVerdictRefusesDeploy,
  probeErpcUpstreamTableForChain,
} from "../scripts/lib/ponder-rpc-probe.ts";
import {
  providerFixtureErpcEthChainId84532,
  providerFixtureErpcGetBlockNull,
  providerFixtureErpcGetBlockPrunedError,
  providerFixtureErpcGetBlockStart84532,
  providerFixtureErpcGetLogsEmpty,
} from "./fixtures/providers/index.ts";

const CHAIN = 84532;
const START = 46_119_704;
const FLOOR = 59_500_000;
const WINDOW = 10_000;
const ADDR = [
  "0x1ffdec27d14567b34548ba63269c0745227f1949",
  "0x2222222222222222222222222222222222222222",
  "0x3333333333333333333333333333333333333333",
] as `0x${string}`[];

type RpcHandler = (method: string, params: unknown[]) => {
  httpStatus?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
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

function hexToNum(h: unknown): number {
  if (typeof h !== "string") return NaN;
  return Number.parseInt(h, 16);
}

const BUDGET = "budget-test";

describe("eRPC upstream admission (ADR 0022 §b)", () => {
  it("parseEarliestAvailableFloor reads explicit prune messages", () => {
    assert.equal(
      parseEarliestAvailableFloor(
        providerFixtureErpcGetBlockPrunedError.error.message,
      ),
      59_500_000,
    );
  });

  it("primary floor 0 ok on recorded start-block fixture", async () => {
    const url = "https://primary-full.example";
    const table: ErpcConfigTable = {
      budgets: [{ id: BUDGET, maxCount: 10_000, period: "1h" }],
      upstreams: [
        {
          id: "prim",
          endpoint: url,
          chainId: CHAIN,
          role: "primary",
          rateLimitBudget: BUDGET,
          blockAvailabilityLower: 0,
          getLogsAutoSplittingRangeThreshold: WINDOW,
        },
      ],
    };
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table,
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method) => {
          if (method === "eth_chainId") {
            return { result: providerFixtureErpcEthChainId84532.result };
          }
          if (method === "eth_getBlockByNumber") {
            return {
              result: {
                ...providerFixtureErpcGetBlockStart84532.result,
                number: `0x${START.toString(16)}`,
              },
            };
          }
          if (method === "eth_getLogs") {
            return {
              result: [
                {
                  address: ADDR[0],
                  logIndex: "0x0",
                },
              ],
            };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.upstreams[0]?.verdict, "ok");
    assert.equal(result.upstreams[0]?.admitted, true);
  });

  it("head-floor primary admitted on explicit refusal below the floor", async () => {
    const url = "https://primary-head.example";
    const table: ErpcConfigTable = {
      budgets: [{ id: BUDGET, maxCount: 10_000, period: "1h" }],
      upstreams: [
        {
          id: "head",
          endpoint: url,
          chainId: CHAIN,
          role: "primary",
          rateLimitBudget: BUDGET,
          blockAvailabilityLower: FLOOR,
          getLogsAutoSplittingRangeThreshold: 1000,
        },
      ],
    };
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table,
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixtureErpcEthChainId84532.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < FLOOR) {
              return { error: providerFixtureErpcGetBlockPrunedError.error };
            }
            return {
              result: {
                ...providerFixtureErpcGetBlockStart84532.result,
                number: `0x${n.toString(16)}`,
              },
            };
          }
          if (method === "eth_getLogs") {
            return { error: providerFixtureErpcGetBlockPrunedError.error };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.upstreams[0]?.verdict, "ok");
    assert.equal(result.upstreams[0]?.admitted, true);
    assert.equal(result.upstreams[0]?.measuredFloor, FLOOR);
  });

  it("null below the floor is silent_prune — never admitted", async () => {
    const url = "https://head-null.example";
    const table: ErpcConfigTable = {
      budgets: [{ id: BUDGET, maxCount: 10_000, period: "1h" }],
      upstreams: [
        {
          id: "nullpeer",
          endpoint: url,
          chainId: CHAIN,
          role: "primary",
          rateLimitBudget: BUDGET,
          blockAvailabilityLower: FLOOR,
          getLogsAutoSplittingRangeThreshold: 1000,
        },
      ],
    };
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table,
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixtureErpcEthChainId84532.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < FLOOR) {
              return { result: providerFixtureErpcGetBlockNull.result };
            }
            return {
              result: {
                number: `0x${n.toString(16)}`,
              },
            };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "silent_prune");
    assert.equal(result.upstreams[0]?.admitted, false);
    assert.equal(
      ponderRpcProbeVerdictRefusesDeploy("silent_prune"),
      true,
    );
  });

  it("empty eth_getLogs below the floor is silent_prune — never admitted", async () => {
    const url = "https://head-empty.example";
    const table: ErpcConfigTable = {
      budgets: [{ id: BUDGET, maxCount: 10_000, period: "1h" }],
      upstreams: [
        {
          id: "emptypeer",
          endpoint: url,
          chainId: CHAIN,
          role: "primary",
          rateLimitBudget: BUDGET,
          blockAvailabilityLower: FLOOR,
          getLogsAutoSplittingRangeThreshold: 1000,
        },
      ],
    };
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table,
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixtureErpcEthChainId84532.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < FLOOR) {
              return { error: providerFixtureErpcGetBlockPrunedError.error };
            }
            return {
              result: {
                number: `0x${n.toString(16)}`,
              },
            };
          }
          if (method === "eth_getLogs") {
            return { result: providerFixtureErpcGetLogsEmpty.result };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "silent_prune");
    assert.equal(result.upstreams[0]?.admitted, false);
  });
});
