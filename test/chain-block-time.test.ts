/**
 * Chain block-time invariant (#169): assumed viem / Ponder block time must not
 * exceed the value measured from two on-chain timestamps.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CHAIN_BLOCK_TIME_SAMPLE_DISTANCE,
  assumedBlockTimeMs,
  blockTimeExceedsMeasured,
  checkChainBlockTime,
  measuredBlockTimeUpperMs,
  productionPrimaryRpcUrl,
} from "../lib/architecture/chain-block-time.ts";
import { commercialErpcRpcUrl } from "../lib/architecture/erpc-writer-transport.ts";

const HUB = 84532;
const HEAD = 50_000_000;

function jsonResponse(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function chainFetch(blockTimeMs: number): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      method: string;
      params: unknown[];
    };
    if (body.method !== "eth_getBlockByNumber") {
      return jsonResponse(null, 500);
    }
    const tag = body.params[0];
    const number =
      tag === "latest" ? HEAD : Number.parseInt(String(tag), 16);
    const timestamp = Math.floor((number * blockTimeMs) / 1000);
    return jsonResponse({
      number: `0x${number.toString(16)}`,
      timestamp: `0x${timestamp.toString(16)}`,
    });
  };
}

describe("chain block-time invariant", () => {
  it("installed Base Sepolia assumed block time is at most 200 ms", () => {
    assert.ok(assumedBlockTimeMs(HUB) <= 200);
  });

  it("a chain with no viem blockTime uses Ponder's 1 s assumption", () => {
    assert.equal(assumedBlockTimeMs(11155111), 1_000);
  });

  it("passes when the assumed value is at most the measured upper bound", async () => {
    const result = await checkChainBlockTime(HUB, commercialErpcRpcUrl(HUB), {
      fetch: chainFetch(200),
    });
    assert.equal(result.verdict, "ok");
  });

  it("planted control: a larger assumed blockTime refuses", async () => {
    const earlierTs = Math.floor(
      ((HEAD - CHAIN_BLOCK_TIME_SAMPLE_DISTANCE) * 200) / 1000,
    );
    const laterTs = Math.floor((HEAD * 200) / 1000);
    const measured = measuredBlockTimeUpperMs(earlierTs, laterTs);
    assert.equal(blockTimeExceedsMeasured(measured + 1, earlierTs, laterTs), true);

    const result = await checkChainBlockTime(HUB, commercialErpcRpcUrl(HUB), {
      fetch: chainFetch(200),
      assumedMs: 2_000,
    });
    assert.equal(result.verdict, "exceeds");
  });

  it("names a missing timestamp instead of inventing one", async () => {
    const fetchFn: typeof fetch = async () =>
      jsonResponse({ number: "0x1", timestamp: undefined });
    const result = await checkChainBlockTime(HUB, commercialErpcRpcUrl(HUB), {
      fetch: fetchFn,
    });
    assert.equal(result.verdict, "unmeasured");
  });

  it("reads the first production primary for each commercial chain", () => {
    assert.equal(
      productionPrimaryRpcUrl(HUB),
      "https://base-sepolia-rpc.publicnode.com",
    );
    assert.equal(productionPrimaryRpcUrl(11155111), "https://sepolia.drpc.org");
  });
});
