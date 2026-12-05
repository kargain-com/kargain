/**
 * EIP-1193 face of {@link SimChain} — the transport under the REAL
 * `createEvmStorageDepositPorts`, so the nonce search and finality rules of
 * the product port run against the simulated chain.
 */

import { createClient, custom, type Client } from "viem";

import {
  EVM_FINAL_DEPTH,
  type ChainTx,
  type SimChain,
} from "@/test/helpers/storage-port-sim-chain";

const hex = (n: number | bigint): `0x${string}` => `0x${n.toString(16)}`;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const BLOOM = `0x${"0".repeat(512)}`;

function blockHashOf(height: number): string {
  return `0x${(height + 0xb10c0000).toString(16).padStart(64, "0")}`;
}

function txObject(chain: SimChain, tx: ChainTx, chainId: number) {
  const mined = tx.status === "mined" && tx.minedAt != null;
  return {
    blockHash: mined ? blockHashOf(tx.minedAt!) : null,
    blockNumber: mined ? hex(tx.minedAt!) : null,
    chainId: hex(chainId),
    from: tx.from,
    gas: hex(21_000),
    gasPrice: hex(1),
    maxFeePerGas: hex(1),
    maxPriorityFeePerGas: hex(1),
    hash: tx.id,
    input: "0x",
    nonce: hex(tx.nonce),
    to: tx.to,
    transactionIndex: mined ? hex(0) : null,
    value: hex(tx.value),
    type: "0x2",
    accessList: [],
    v: "0x0",
    r: hex(1),
    s: hex(1),
    yParity: "0x0",
  };
}

function blockObject(
  chain: SimChain,
  number: number,
  full: boolean,
  chainId: number,
) {
  const inBlock = chain.txs
    .filter((t) => t.status === "mined" && t.minedAt === number)
    .sort((a, b) => a.nonce - b.nonce);
  return {
    number: hex(number),
    hash: blockHashOf(number),
    parentHash: number > 0 ? blockHashOf(number - 1) : ZERO_HASH,
    nonce: "0x0000000000000000",
    sha3Uncles: ZERO_HASH,
    logsBloom: BLOOM,
    transactionsRoot: ZERO_HASH,
    stateRoot: ZERO_HASH,
    receiptsRoot: ZERO_HASH,
    miner: `0x${"0".repeat(40)}`,
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x0",
    gasLimit: hex(30_000_000),
    gasUsed: "0x0",
    timestamp: hex(1_700_000_000 + number * 12),
    baseFeePerGas: hex(1),
    mixHash: ZERO_HASH,
    uncles: [],
    transactions: full ? inBlock.map((t) => txObject(chain, t, chainId)) : inBlock.map((t) => t.id),
  };
}

function resolveBlock(chain: SimChain, tag: unknown): number {
  if (tag === "latest" || tag === "pending") return chain.height;
  if (tag === "finalized" || tag === "safe") {
    return Math.max(0, chain.height - EVM_FINAL_DEPTH + 1);
  }
  if (tag === "earliest") return 0;
  if (typeof tag === "string" && tag.startsWith("0x")) return Number.parseInt(tag, 16);
  throw new Error(`sim rpc: unsupported block tag ${String(tag)}`);
}

/**
 * `guard` runs before every request: after a crash the process is gone, so the
 * chain stops answering.
 */
export function createSimChainClient(args: {
  chain: SimChain;
  chainId: number;
  guard: () => void;
}): Client {
  const { chain, chainId, guard } = args;
  return createClient({
    cacheTime: 0,
    transport: custom({
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        guard();
        await Promise.resolve();
        guard();
        const p = (params ?? []) as unknown[];
        switch (method) {
          case "eth_chainId":
            return hex(chainId);
          case "eth_blockNumber":
            return hex(chain.height);
          case "eth_getTransactionCount": {
            const who = String(p[0]);
            if (p[1] === "pending") return hex(chain.rpcPendingNonce(who));
            return hex(chain.countAt(who, resolveBlock(chain, p[1])));
          }
          case "eth_getBlockByNumber": {
            const n = resolveBlock(chain, p[0]);
            if (n > chain.height) return null;
            return blockObject(chain, n, p[1] === true, chainId);
          }
          case "eth_getTransactionByHash": {
            const tx = chain.get(String(p[0]));
            // A node that saw a transaction keeps answering for it after replacement.
            return tx == null ? null : txObject(chain, tx, chainId);
          }
          case "eth_getTransactionReceipt": {
            const tx = chain.get(String(p[0]));
            if (tx == null || tx.status !== "mined" || tx.minedAt == null) return null;
            return {
              blockHash: blockHashOf(tx.minedAt),
              blockNumber: hex(tx.minedAt),
              contractAddress: null,
              cumulativeGasUsed: hex(21_000),
              effectiveGasPrice: hex(1),
              from: tx.from,
              gasUsed: hex(21_000),
              logs: [],
              logsBloom: BLOOM,
              status: "0x1",
              to: tx.to,
              transactionHash: tx.id,
              transactionIndex: hex(0),
              type: "0x2",
            };
          }
          default:
            throw new Error(`sim rpc: unsupported method ${method}`);
        }
      },
    }),
  });
}
