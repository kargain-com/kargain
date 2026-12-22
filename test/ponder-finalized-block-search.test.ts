/**
 * Ponder `getFinalizedBlock` on Base Sepolia (#169 Task 4).
 * Imports the installed package by file path — ponder exports only its index.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { baseSepolia } from "viem/chains";

import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "../lib/architecture/erpc-upstream-config.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEAD = 74_360_000;
const BLOCK_TIME_MS = 200;
const REORG_WINDOW_S = 180;
const REORG_WINDOW_BLOCKS = Math.ceil(REORG_WINDOW_S / (BLOCK_TIME_MS / 1000));
const HUB = 84532;

type FinalizedModule = {
  getFinalizedBlock: (args: {
    chain: {
      reorgWindow: number;
      viemChain: { blockTime?: number };
    };
    rpc: {
      request: (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>;
    };
    latestBlock: { number: string; timestamp: string };
  }) => Promise<{ number: string; timestamp: string }>;
};

function covers(blockNumber: number): boolean {
  return PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.some((row) => {
    if (row.chainId !== HUB) return false;
    if (row.role === "archive") return false;
    if (blockNumber < row.blockAvailabilityLower) return false;
    if (
      row.role === "protected" &&
      blockNumber > row.blockAvailabilityUpper
    ) {
      return false;
    }
    return true;
  });
}

function timestampHex(blockNumber: number): string {
  const ts = Math.floor((blockNumber * BLOCK_TIME_MS) / 1000);
  return `0x${ts.toString(16)}`;
}

describe("Ponder finalized-block search stays near the Base Sepolia head", () => {
  it("no getFinalizedBlock read falls below head minus the reorg-window block count", async () => {
    const mod = (await import(
      pathToFileURL(
        join(ROOT, "node_modules/ponder/dist/esm/utils/finality.js"),
      ).href
    )) as FinalizedModule;

    const reads: number[] = [];
    const latestBlock = {
      number: `0x${HEAD.toString(16)}`,
      timestamp: timestampHex(HEAD),
    };

    await mod.getFinalizedBlock({
      chain: {
        reorgWindow: REORG_WINDOW_S,
        viemChain: baseSepolia,
      },
      latestBlock,
      rpc: {
        request: async ({ method, params }) => {
          assert.equal(method, "eth_getBlockByNumber");
          const tag = params[0];
          const number =
            tag === "latest" ? HEAD : Number.parseInt(String(tag), 16);
          reads.push(number);
          if (!covers(number)) {
            throw new Error(`unserved block ${number}`);
          }
          const hash = `0x${number.toString(16).padStart(64, "0")}`;
          return {
            hash,
            parentHash: `0x${(number - 1).toString(16).padStart(64, "0")}`,
            number: `0x${number.toString(16)}`,
            timestamp: timestampHex(number),
            logsBloom: `0x${"0".repeat(512)}`,
            transactions: [],
          };
        },
      },
    });

    assert.ok(reads.length > 0, "search must read at least one block");
    const floor = HEAD - REORG_WINDOW_BLOCKS;
    for (const number of reads) {
      assert.ok(
        number >= floor,
        `read ${number} falls below head minus the reorg window (${floor})`,
      );
    }
  });
});
