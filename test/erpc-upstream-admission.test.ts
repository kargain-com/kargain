/**
 * ADR 0022 §b / #144 / #167: probe admission from the eRPC upstream table on
 * recorded fixtures (ok, explicit refuse, null, empty, measured floor).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ErpcConfigTable } from "../lib/architecture/erpc-upstream-config.ts";
import {
  ponderRpcProbeVerdictRefusesDeploy,
  probeErpcUpstreamTableForChain,
} from "../scripts/lib/ponder-rpc-probe.ts";
import {
  providerFixtureBaseOrgGetBlockBelowFloor,
  providerFixtureBaseOrgGetLogsBelowFloor,
  providerFixtureDrpcGetBlockStart84532,
  providerFixtureErpcEthChainId84532,
  providerFixtureErpcGetBlockStart84532,
  providerFixtureErpcGetLogsEmpty,
  providerFixtureErpcRateLimited,
  providerFixturePublicnodeEthBlockNumber,
  providerFixturePublicnodeEthChainId84532,
  providerFixturePublicnodeGetBlockAtFloor,
  providerFixturePublicnodeGetBlockBelowFloor,
  providerFixturePublicnodeGetBlockHead,
  providerFixturePublicnodeGetLogsBelowFloor,
  providerFixtureTenderlyEthBlockNumber,
  providerFixtureTenderlyEthChainId84532,
  providerFixtureTenderlyGetBlockBelowStart84532,
  providerFixtureTenderlyGetBlockStart84532,
} from "./fixtures/providers/index.ts";

const CHAIN = 84532;
const START = 46_119_704;
const CONFIGURED_FLOOR = 59_500_000;
const WINDOW = 10_000;
const ADDR = [
  "0x1ffdec27d14567b34548ba63269c0745227f1949",
  "0x2222222222222222222222222222222222222222",
  "0x3333333333333333333333333333333333333333",
] as `0x${string}`[];

const MEASURED_FLOOR = Number.parseInt(
  String(providerFixturePublicnodeGetBlockAtFloor.result.number),
  16,
);
const HEAD = Number.parseInt(
  providerFixturePublicnodeEthBlockNumber.result,
  16,
);
const TENDERLY_HEAD = Number.parseInt(
  providerFixtureTenderlyEthBlockNumber.result,
  16,
);

type RpcHandler = (
  method: string,
  params: unknown[],
) => {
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

function servedBlock(n: number): Record<string, unknown> {
  const recorded =
    n === HEAD
      ? providerFixturePublicnodeGetBlockHead.result
      : providerFixturePublicnodeGetBlockAtFloor.result;
  return { ...recorded, number: `0x${n.toString(16)}` };
}

function headFloorTable(
  url: string,
  configuredFloor: number,
): ErpcConfigTable {
  return {
    budgets: [],
    upstreams: [
      {
        id: "head",
        endpoint: url,
        chainId: CHAIN,
        role: "primary",
        blockAvailabilityLower: configuredFloor,
        getLogsAutoSplittingRangeThreshold: 1000,
      },
    ],
  };
}

describe("eRPC upstream admission (ADR 0022 §b)", () => {
  it("primary floor 0 ok on recorded start-block fixture", async () => {
    const url = "https://primary-full.example";
    const table: ErpcConfigTable = {
      budgets: [],
      upstreams: [
        {
          id: "prim",
          endpoint: url,
          chainId: CHAIN,
          role: "primary",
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

  it("head-floor primary admitted on publicnode recorded refuse below the measured floor", async () => {
    const url = "https://primary-head.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < MEASURED_FLOOR) {
              return {
                error: providerFixturePublicnodeGetBlockBelowFloor.error,
              };
            }
            return { result: servedBlock(n) };
          }
          if (method === "eth_getLogs") {
            return {
              error: providerFixturePublicnodeGetLogsBelowFloor.error,
            };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.upstreams[0]?.verdict, "ok");
    assert.equal(result.upstreams[0]?.admitted, true);
    assert.equal(result.upstreams[0]?.measuredFloor, MEASURED_FLOOR);
    assert.equal(result.upstreams[0]?.configuredFloor, CONFIGURED_FLOOR);
    assert.equal(result.upstreams[0]?.head, HEAD);
  });

  it("head-floor primary refused when the registry start block is served (floor-0 row)", async () => {
    const url = "https://base-sepolia.gateway.tenderly.co";
    let belowStartReads = 0;
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixtureTenderlyEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixtureTenderlyEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < START) {
              belowStartReads += 1;
              return {
                result: providerFixtureTenderlyGetBlockBelowStart84532.result,
              };
            }
            if (n === START) {
              return {
                result: providerFixtureTenderlyGetBlockStart84532.result,
              };
            }
            if (n === TENDERLY_HEAD) {
              return {
                result: {
                  ...providerFixtureTenderlyGetBlockStart84532.result,
                  number: providerFixtureTenderlyEthBlockNumber.result,
                },
              };
            }
            return { error: { message: `unexpected block ${n}` } };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "rpc_error");
    assert.equal(result.upstreams[0]?.admitted, false);
    assert.ok(
      result.upstreams[0]?.detail?.includes(
        `serves registry start block ${START}`,
      ),
    );
    assert.equal(belowStartReads, 0);
  });

  it("head-floor primary admitted on recorded earliest available N refuse", async () => {
    const url = "https://primary-earliest.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, MEASURED_FLOOR + 1_000),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < MEASURED_FLOOR) {
              return {
                error: providerFixtureBaseOrgGetBlockBelowFloor.error,
              };
            }
            return { result: servedBlock(n) };
          }
          if (method === "eth_getLogs") {
            return {
              error: providerFixturePublicnodeGetLogsBelowFloor.error,
            };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.upstreams[0]?.verdict, "ok");
    assert.equal(result.upstreams[0]?.admitted, true);
    assert.equal(result.upstreams[0]?.measuredFloor, MEASURED_FLOOR);
    assert.equal(
      result.upstreams[0]?.configuredFloor,
      MEASURED_FLOOR + 1_000,
    );
    assert.equal(result.upstreams[0]?.head, HEAD);
  });

  it("null below the floor is silent_prune — never admitted", async () => {
    const url = "https://head-null.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < MEASURED_FLOOR) {
              return { result: providerFixtureDrpcGetBlockStart84532.result };
            }
            return { result: servedBlock(n) };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "silent_prune");
    assert.equal(result.upstreams[0]?.admitted, false);
    assert.equal(ponderRpcProbeVerdictRefusesDeploy("silent_prune"), true);
  });

  it("empty eth_getLogs below the floor is silent_prune — never admitted", async () => {
    const url = "https://head-empty.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < MEASURED_FLOOR) {
              return {
                error: providerFixturePublicnodeGetBlockBelowFloor.error,
              };
            }
            return { result: servedBlock(n) };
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

  it("a recorded log array below the floor is silent_prune — never admitted", async () => {
    const url = "https://head-logs.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            const n = hexToNum(params[0]);
            if (n < MEASURED_FLOOR) {
              return {
                error: providerFixtureBaseOrgGetBlockBelowFloor.error,
              };
            }
            return { result: servedBlock(n) };
          }
          if (method === "eth_getLogs") {
            return { result: providerFixtureBaseOrgGetLogsBelowFloor.result };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "silent_prune");
    assert.equal(result.upstreams[0]?.admitted, false);
  });

  it("an endpoint that serves no block is not admitted", async () => {
    const url = "https://head-none.example";
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            return {
              error: providerFixturePublicnodeGetBlockBelowFloor.error,
            };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.admitted, false);
    assert.notEqual(result.upstreams[0]?.verdict, "ok");
  });

  it("a rate limit during bisection is not admitted", async () => {
    const url = "https://head-rate.example";
    let blockReads = 0;
    const result = await probeErpcUpstreamTableForChain(CHAIN, {
      table: headFloorTable(url, CONFIGURED_FLOOR),
      startBlock: START,
      window: WINDOW,
      addresses: ADDR,
      fetch: makeFetch({
        [url]: (method, params) => {
          if (method === "eth_chainId") {
            return { result: providerFixturePublicnodeEthChainId84532.result };
          }
          if (method === "eth_blockNumber") {
            return { result: providerFixturePublicnodeEthBlockNumber.result };
          }
          if (method === "eth_getBlockByNumber") {
            blockReads += 1;
            const n = hexToNum(params[0]);
            if (n === HEAD) {
              return { result: servedBlock(n) };
            }
            return { error: providerFixtureErpcRateLimited.error };
          }
          return { error: { message: `unexpected ${method}` } };
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.upstreams[0]?.verdict, "rate_limited");
    assert.equal(result.upstreams[0]?.admitted, false);
    assert.ok(blockReads >= 2);
  });
});
