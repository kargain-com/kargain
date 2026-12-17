/**
 * Sole owner of commercial eRPC upstream tables and the config builder (ADR 0022 §g).
 * Production and the Docker harness differ only by the table they pass — no other switch.
 * Imports only erpc-writer-transport (data-only ranges). Never imported by the writer.
 *
 * Roles (ADR 0022 §b correction 2026-12-17): primary vs protected are about quota,
 * not history depth. Primaries carry tip; protected stay on a tight budget.
 */

import {
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcOwnedChainIds,
  ERPC_HTTP_PORT,
  ERPC_PROJECT_ID,
} from "./erpc-writer-transport";

/**
 * Routing role (ADR 0022 §b correction 2026-12-17).
 * - primary: tip + failover; floor 0 when full history, else measured head floor.
 * - protected: tight quota; start / below-floor / planned backfill only.
 */
export type ErpcUpstreamRole = "primary" | "protected";

/** One rate-limit budget id. Shared when upstreams draw on one vendor quota. */
export type ErpcBudgetSpec = {
  id: string;
  maxCount: number;
  period: string;
};

/** One admitted upstream row (probe owns admission; this table records the result). */
export type ErpcUpstreamRow = {
  id: string;
  endpoint: string;
  chainId: number;
  role: ErpcUpstreamRole;
  /** Budget id — upstreams that share a vendor quota share this id (§d correction). */
  rateLimitBudget: string;
  /** `evm.blockAvailability.lower.exactBlock`. */
  blockAvailabilityLower: number;
  /** Per-upstream getLogs auto-split threshold (probe window). */
  getLogsAutoSplittingRangeThreshold: number;
  /**
   * Optional score override. Default: primary 2, protected 0.2 (ADR 0022 §d).
   * Harness plants may raise this (e.g. empty peer).
   */
  scoreOverall?: number;
};

/**
 * Input to {@link buildErpcConfig}. Upstream list and budgets are required;
 * other fields are production defaults unless a harness plant mutates them.
 */
export type ErpcConfigTable = {
  upstreams: readonly ErpcUpstreamRow[];
  budgets: readonly ErpcBudgetSpec[];
  /** Finalized block memory cache (ADR 0022 §e). Default true. */
  cacheEnabled?: boolean;
  /** Protected-upstream state poller interval. Default "5m". */
  protectedStatePollerInterval?: string;
  logLevel?: string;
};

const PRIMARY_SCORE = 2;
const PROTECTED_SCORE = 0.2;

/**
 * Writer tip poll ≈ 1/s per chain → 3600/h (#140 / #141).
 * eRPC primary state poller at default 30 s → 2 req/tick × 120 = 240/h
 * (`architecture/evm/evm_state_poller.go` L502–~600; `common/defaults.go` L2175–2179).
 * Primary budget must carry tip: 3600 + 240 + margin.
 */
export const ERPC_PRIMARY_BUDGET_MAX_COUNT = 10_000;
export const ERPC_PRIMARY_BUDGET_PERIOD = "1h";

/**
 * Protected budget without tip (§d correction 2026-12-17):
 * state poller at 5 m (2×12=24/h) + planned backfill 60/h = 84/h.
 */
export const ERPC_PROTECTED_BUDGET_MAX_COUNT = 84;
export const ERPC_PROTECTED_BUDGET_PERIOD = "1h";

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
  return row.role === "primary" ? PRIMARY_SCORE : PROTECTED_SCORE;
}

/**
 * eRPC’s default outbound User-Agent is `erpc (…)` (`clients/http_json_rpc_client.go`).
 * Cloudflare on thirdweb (and similar edges) returns 403 for that token → eRPC maps it
 * to `ErrEndpointUnauthorized` and the primary never carries history. Override on every
 * upstream so public keyless peers stay reachable from Compose egress.
 */
export const ERPC_UPSTREAM_USER_AGENT = "kargain-indexer/1";

function buildUpstream(row: ErpcUpstreamRow, table: ErpcConfigTable): Record<string, unknown> {
  const isProtected = row.role === "protected";
  const evm: Record<string, unknown> = {
    chainId: row.chainId,
    getLogsAutoSplittingRangeThreshold: row.getLogsAutoSplittingRangeThreshold,
    blockAvailability: {
      lower: { exactBlock: row.blockAvailabilityLower },
    },
  };
  if (isProtected) {
    evm.statePollerInterval =
      table.protectedStatePollerInterval ?? "5m";
  }
  return {
    id: row.id,
    endpoint: row.endpoint,
    rateLimitBudget: row.rateLimitBudget,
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
    // Per-upstream jsonRpc (not upstreamDefaults): explicit block disables default merge.
    jsonRpc: {
      headers: {
        "User-Agent": ERPC_UPSTREAM_USER_AGENT,
      },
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
  if (table.budgets.length === 0) {
    throw new Error("buildErpcConfig: budget list is empty");
  }
  const budgetIds = new Set(table.budgets.map((b) => b.id));
  for (const row of table.upstreams) {
    if (!budgetIds.has(row.rateLimitBudget)) {
      throw new Error(
        `buildErpcConfig: upstream ${row.id} references unknown budget ${row.rateLimitBudget}`,
      );
    }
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
    // Internal scrape only (Compose does not publish 4001). Ops: OPERATIONS § eRPC.
    metrics: {
      enabled: true,
      hostV4: "0.0.0.0",
      port: 4001,
    },
    rateLimiters: {
      budgets: table.budgets.map((b) => ({
        id: b.id,
        rules: [
          {
            method: "*",
            maxCount: b.maxCount,
            period: b.period,
          },
        ],
      })),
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
            // Keep low: public keyless peers cordon on burst (thirdweb capacity).
            getLogsSplitConcurrency: 1,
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

function primaryBudget(id: string): ErpcBudgetSpec {
  return {
    id,
    maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
    period: ERPC_PRIMARY_BUDGET_PERIOD,
  };
}

function protectedBudget(id: string): ErpcBudgetSpec {
  return {
    id,
    maxCount: ERPC_PROTECTED_BUDGET_MAX_COUNT,
    period: ERPC_PROTECTED_BUDGET_PERIOD,
  };
}

/**
 * Production upstream table (ADR 0022 §b/§d correction 2026-12-17 / #144).
 * Floors and thresholds from probe admission; no secrets; public keyless only.
 * Never admits a provider that answers null/empty below its floor.
 *
 * Budgets match vendor quota scope: Tenderly gateway egress is per client
 * address across both chains → one shared protected budget. Every other
 * provider has its own primary budget sized for tip (3600/h + poller).
 */
export const PRODUCTION_ERPC_UPSTREAM_TABLE: ErpcConfigTable = {
  budgets: [
    // Shared across both thirdweb upstreams (same Cloudflare edge / client IP).
    primaryBudget("budget-thirdweb"),
    primaryBudget("budget-publicnode-84532"),
    primaryBudget("budget-drpc-11155111"),
    // Shared across both Tenderly gateway upstreams (per-address egress).
    protectedBudget("budget-tenderly-gateway"),
  ],
  upstreams: [
    // Base Sepolia — two primaries (different vendors) + protected Tenderly
    {
      id: "84532-thirdweb",
      endpoint: "https://84532.rpc.thirdweb.com",
      chainId: 84532,
      role: "primary",
      rateLimitBudget: "budget-thirdweb",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    {
      id: "84532-publicnode",
      endpoint: "https://base-sepolia-rpc.publicnode.com",
      chainId: 84532,
      role: "primary",
      rateLimitBudget: "budget-publicnode-84532",
      blockAvailabilityLower: 59_500_000,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    {
      id: "84532-tenderly",
      endpoint: "https://base-sepolia.gateway.tenderly.co",
      chainId: 84532,
      role: "protected",
      rateLimitBudget: "budget-tenderly-gateway",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 10_000,
    },
    // Ethereum Sepolia — two primaries (drpc + thirdweb) + protected Tenderly.
    {
      id: "11155111-drpc",
      endpoint: "https://sepolia.drpc.org",
      chainId: 11155111,
      role: "primary",
      rateLimitBudget: "budget-drpc-11155111",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
    {
      id: "11155111-thirdweb",
      endpoint: "https://11155111.rpc.thirdweb.com",
      chainId: 11155111,
      role: "primary",
      rateLimitBudget: "budget-thirdweb",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    {
      id: "11155111-tenderly",
      endpoint: "https://sepolia.gateway.tenderly.co",
      chainId: 11155111,
      role: "protected",
      rateLimitBudget: "budget-tenderly-gateway",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
  ],
};

/** Policy helper: production table chain set ⊆ writer-transport owned chains. */
export function productionTableChainIdsAgreeWithWriterTransport(): boolean {
  const owned = new Set(commercialErpcOwnedChainIds());
  return productionErpcUpstreamChainIds().every((id) => owned.has(id));
}
