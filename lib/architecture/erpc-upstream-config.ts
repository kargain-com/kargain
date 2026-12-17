/**
 * Sole owner of commercial eRPC upstream tables and the config builder (ADR 0022 §g).
 * Production and the Docker harness differ only by the table they pass — no other switch.
 * Imports only erpc-writer-transport (data-only ranges). Never imported by the writer.
 */

import {
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcOwnedChainIds,
  ERPC_HTTP_PORT,
  ERPC_PROJECT_ID,
} from "./erpc-writer-transport";

/** History serves the start block; head_only sits above a measured floor. */
export type ErpcUpstreamRole = "history" | "head_only";

/** One admitted upstream row (probe owns admission; this table records the result). */
export type ErpcUpstreamRow = {
  id: string;
  endpoint: string;
  chainId: number;
  role: ErpcUpstreamRole;
  /** `evm.blockAvailability.lower.exactBlock`. */
  blockAvailabilityLower: number;
  /** Per-upstream getLogs auto-split threshold (probe window). */
  getLogsAutoSplittingRangeThreshold: number;
  /**
   * Optional score override. Default: history 0.2, head_only 2 (ADR 0022 §d).
   * Harness plants may raise this (e.g. empty peer).
   */
  scoreOverall?: number;
};

/**
 * Input to {@link buildErpcConfig}. Upstream list is required; other fields are
 * production defaults unless a harness plant mutates them.
 */
export type ErpcConfigTable = {
  upstreams: readonly ErpcUpstreamRow[];
  /** Finalized block memory cache (ADR 0022 §e). Default true. */
  cacheEnabled?: boolean;
  /** History request budget maxCount (ADR 0022 §d). Default 144. */
  historyBudgetMaxCount?: number;
  /** History request budget period. Default "1h". */
  historyBudgetPeriod?: string;
  /** History state poller interval. Default "5m". */
  historyStatePollerInterval?: string;
  logLevel?: string;
};

const HISTORY_SCORE = 0.2;
const HEAD_SCORE = 2;
const HISTORY_BUDGET_ID = "history-budget";
const HEAD_BUDGET_ID = "head-budget";

function memoryCache(): Record<string, unknown> {
  return {
    evmJsonRpcCache: {
      connectors: [
        {
          id: "memory",
          driver: "memory",
          memory: {
            maxItems: 10_000,
            maxTotalSize: "64MB",
          },
        },
      ],
      policies: [
        {
          connector: "memory",
          network: "*",
          method: "eth_getBlockByNumber|eth_getBlockByHash",
          finality: "finalized",
          // Finalized blocks are immutable; no TTL. Bound by maxItems/maxTotalSize.
          ttl: "0",
        },
      ],
    },
  };
}

function scoreFor(row: ErpcUpstreamRow): number {
  if (row.scoreOverall != null) return row.scoreOverall;
  return row.role === "history" ? HISTORY_SCORE : HEAD_SCORE;
}

function buildUpstream(row: ErpcUpstreamRow, table: ErpcConfigTable): Record<string, unknown> {
  const isHistory = row.role === "history";
  const evm: Record<string, unknown> = {
    chainId: row.chainId,
    getLogsAutoSplittingRangeThreshold: row.getLogsAutoSplittingRangeThreshold,
    blockAvailability: {
      lower: { exactBlock: row.blockAvailabilityLower },
    },
  };
  if (isHistory) {
    evm.statePollerInterval =
      table.historyStatePollerInterval ?? "5m";
  }
  return {
    id: row.id,
    endpoint: row.endpoint,
    rateLimitBudget: isHistory ? HISTORY_BUDGET_ID : HEAD_BUDGET_ID,
    rateLimitAutoTune: { enabled: false },
    routing: {
      scoreMultipliers: [
        {
          network: "*",
          method: "*",
          overall: scoreFor(row),
        },
      ],
    },
    evm,
  };
}

function chainIdsInTable(table: ErpcConfigTable): number[] {
  const ids = new Set<number>();
  for (const row of table.upstreams) ids.add(row.chainId);
  return [...ids].sort((a, b) => a - b);
}

/**
 * Build a default-exportable eRPC config object from one upstream table.
 * Implements ADR 0022 §d–§f (scores, budgets, poller, cache, getLogs range).
 */
export function buildErpcConfig(table: ErpcConfigTable): Record<string, unknown> {
  if (table.upstreams.length === 0) {
    throw new Error("buildErpcConfig: upstream table is empty");
  }
  const chainIds = chainIdsInTable(table);
  for (const chainId of chainIds) {
    // Refuse unknown chains rather than inventing a range.
    commercialErpcGetLogsMaxAllowedRange(chainId);
  }

  const cacheEnabled = table.cacheEnabled !== false;
  const cfg: Record<string, unknown> = {
    logLevel: table.logLevel ?? "warn",
    server: {
      httpHostV4: "0.0.0.0",
      httpPortV4: ERPC_HTTP_PORT,
      maxTimeout: "30s",
    },
    metrics: { enabled: false },
    rateLimiters: {
      budgets: [
        {
          id: HISTORY_BUDGET_ID,
          rules: [
            {
              method: "*",
              maxCount: table.historyBudgetMaxCount ?? 144,
              period: table.historyBudgetPeriod ?? "1h",
            },
          ],
        },
        {
          id: HEAD_BUDGET_ID,
          rules: [
            {
              method: "*",
              maxCount: 5000,
              period: "1s",
            },
          ],
        },
      ],
    },
    projects: [
      {
        id: ERPC_PROJECT_ID,
        networks: chainIds.map((chainId) => ({
          architecture: "evm",
          evm: {
            chainId,
            getLogsMaxAllowedRange: commercialErpcGetLogsMaxAllowedRange(chainId),
            getLogsSplitOnError: true,
            getLogsSplitConcurrency: 4,
          },
        })),
        upstreams: table.upstreams.map((row) => buildUpstream(row, table)),
      },
    ],
  };

  if (cacheEnabled) {
    cfg.database = memoryCache();
  }

  return cfg;
}

/** Upstreams for one commercial chain id from the production table. */
export function productionErpcUpstreamsForChain(
  chainId: number,
): readonly ErpcUpstreamRow[] {
  return PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter(
    (row) => row.chainId === chainId,
  );
}

/** Chain ids present in the production upstream table. */
export function productionErpcUpstreamChainIds(): number[] {
  return chainIdsInTable(PRODUCTION_ERPC_UPSTREAM_TABLE);
}

/**
 * Production upstream table (ADR 0022 Context 4 / #144).
 * Floors and thresholds from probe admission; no secrets; public keyless only.
 * Never admits a provider that answers null/empty below its floor (ADR 0022 §b).
 */
export const PRODUCTION_ERPC_UPSTREAM_TABLE: ErpcConfigTable = {
  upstreams: [
    // Base Sepolia (84532) — history (two vendors)
    {
      id: "84532-thirdweb",
      endpoint: "https://84532.rpc.thirdweb.com",
      chainId: 84532,
      role: "history",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    {
      id: "84532-tenderly",
      endpoint: "https://base-sepolia.gateway.tenderly.co",
      chainId: 84532,
      role: "history",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 10_000,
    },
    // Base Sepolia — head-only (measured floor 2026-12-17: earliest available 59_500_000)
    {
      id: "84532-publicnode",
      endpoint: "https://base-sepolia-rpc.publicnode.com",
      chainId: 84532,
      role: "head_only",
      blockAvailabilityLower: 59_500_000,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    // sepolia.base.org: getLogs below floor returned a non-error array (silent) — never admit.
    // Ethereum Sepolia (11155111) — history (two vendors; not the same sole vendor as 84532)
    {
      id: "11155111-tenderly",
      endpoint: "https://sepolia.gateway.tenderly.co",
      chainId: 11155111,
      role: "history",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
    {
      id: "11155111-drpc",
      endpoint: "https://sepolia.drpc.org",
      chainId: 11155111,
      role: "history",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
    // Ethereum Sepolia head-only: publicnode is history_pruned on Context 4;
    // admit only after probe shows explicit refuse (not null/empty). Omitted until then.
  ],
};

/** Policy helper: production table chain set ⊆ writer-transport owned chains. */
export function productionTableChainIdsAgreeWithWriterTransport(): boolean {
  const owned = new Set(commercialErpcOwnedChainIds());
  return productionErpcUpstreamChainIds().every((id) => owned.has(id));
}
