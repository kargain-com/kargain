/**
 * Sole owner of commercial eRPC upstream tables and the config builder (ADR 0022 §g).
 * Production and the Docker harness differ only by the table they pass — no other switch.
 * Imports only erpc-writer-transport (data-only ranges). Never imported by the writer.
 *
 * Roles (ADR 0022 §b correction 2026-12-17): primary vs protected are about quota,
 * not history depth. Primaries carry tip; protected stay on a tight budget.
 * Keyless primaries carry no Kargain budget (ADR 0022 §d correction 2026-12-19 item 3).
 * Protected rows are bounded to the start window (ADR 0022 correction 2026-12-20).
 *
 * Archive role (ADR 0023 §a/§d/§f): history at or below the newest cut. The cut
 * is a builder input per chain, not a row field. The production table does not
 * carry an archive row until the implementation that follows this harness.
 */

import {
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcOwnedChainIds,
  ERPC_HTTP_PORT,
  ERPC_PROJECT_ID,
} from "./erpc-writer-transport";

/**
 * Routing role (ADR 0022 §b correction 2026-12-17; ADR 0023 archive).
 * - primary: tip + failover; floor 0 when full history, else measured head floor.
 * - protected: tight quota; start window only. The recorded upper bound is the
 *   last block of that window.
 * - archive: Kargain history; lower bound 0, upper bound and head-lag tolerance
 *   are the newest cut for that chain.
 */
export type ErpcUpstreamRole = "primary" | "protected" | "archive";

/** One rate-limit budget id. Shared when upstreams draw on one vendor quota. */
export type ErpcBudgetSpec = {
  id: string;
  maxCount: number;
  period: string;
};

/** Newest archive cut per chain id. The manifest owns this value (ADR 0023 §f). */
export type ErpcArchiveCuts = Readonly<Record<number, number>>;

type ErpcUpstreamRowFields = {
  id: string;
  endpoint: string;
  chainId: number;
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
 * Tip-carrying upstream. Production primaries omit `rateLimitBudget`
 * (ADR 0022 §d correction 2026-12-19 item 3). A plant may still name one.
 * Primaries have no upper availability bound.
 */
export type ErpcPrimaryRow = ErpcUpstreamRowFields & {
  role: "primary";
  rateLimitBudget?: string;
};

/**
 * Protected upstreams always draw on a budget shared per vendor quota
 * (§d correction). `blockAvailabilityUpper` is required and is the last
 * block of the start window.
 */
export type ErpcProtectedRow = ErpcUpstreamRowFields & {
  role: "protected";
  rateLimitBudget: string;
  /** `evm.blockAvailability.upper.exactBlock`. */
  blockAvailabilityUpper: number;
};

/**
 * Archive upstream (ADR 0023 §a/§d). Endpoint and chain id; the cut is not a
 * row field. No budget. Lower bound 0 and the writer-range split threshold
 * are emitted by the builder.
 */
export type ErpcArchiveRow = {
  id: string;
  endpoint: string;
  chainId: number;
  role: "archive";
  /**
   * Optional score override. Default: 0.2, the non-primary score (ADR 0022 §d).
   */
  scoreOverall?: number;
};

/** One admitted upstream row (probe owns admission; this table records the result). */
export type ErpcUpstreamRow = ErpcPrimaryRow | ErpcProtectedRow | ErpcArchiveRow;

/**
 * Input to {@link buildErpcConfig}. Upstream list is required. Budgets may be
 * empty only when no row names a budget. Other fields are production defaults
 * unless a harness plant mutates them.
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
 * Protected budget (ADR 0022 §d, correction 2026-12-20). Permit takers:
 * each protected row's `finalized` poll takes one permit per poll
 * (`statePollerInterval` 5 m → 12/h per row; head asks take no permit),
 * plus the start and preflight reads of ADR 0022 §d item 5. The value
 * stays 84 unless a measurement shows it is wrong.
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

/** Lower availability bound the builder emits for `row`. Archive is always 0. */
export function erpcRowBlockAvailabilityLower(row: ErpcUpstreamRow): number {
  return row.role === "archive" ? 0 : row.blockAvailabilityLower;
}

/** Per-upstream getLogs split threshold the builder emits for `row`. */
export function erpcRowGetLogsThreshold(row: ErpcUpstreamRow): number {
  return row.role === "archive"
    ? commercialErpcGetLogsMaxAllowedRange(row.chainId)
    : row.getLogsAutoSplittingRangeThreshold;
}

function requireProtectedUpper(row: ErpcProtectedRow): void {
  const upper = row.blockAvailabilityUpper;
  if (!Number.isInteger(upper) || upper <= 0) {
    throw new Error(
      `buildErpcConfig: protected upstream ${row.id} requires blockAvailabilityUpper`,
    );
  }
  if (row.blockAvailabilityLower > upper) {
    throw new Error(
      `buildErpcConfig: protected upstream ${row.id} has its lower bound above the start window`,
    );
  }
}

function requireArchiveCut(
  row: ErpcArchiveRow,
  archiveCuts: ErpcArchiveCuts | undefined,
): number {
  const cut = archiveCuts?.[row.chainId];
  if (cut == null) {
    throw new Error(
      `buildErpcConfig: archive upstream ${row.id} requires a cut for chain ${row.chainId}`,
    );
  }
  if (!Number.isInteger(cut) || cut <= 0) {
    throw new Error(
      `buildErpcConfig: archive cut for chain ${row.chainId} must be a positive integer`,
    );
  }
  return cut;
}

function requireAtMostOneArchivePerChain(table: ErpcConfigTable): void {
  const seen = new Map<number, string>();
  for (const row of table.upstreams) {
    if (row.role !== "archive") continue;
    const prior = seen.get(row.chainId);
    if (prior != null) {
      throw new Error(
        `buildErpcConfig: at most one archive row per chain (chain ${row.chainId}: ${prior}, ${row.id})`,
      );
    }
    seen.set(row.chainId, row.id);
  }
}

function buildUpstream(
  row: ErpcUpstreamRow,
  table: ErpcConfigTable,
  archiveCuts: ErpcArchiveCuts | undefined,
): Record<string, unknown> {
  if (row.role === "archive") {
    const cut = requireArchiveCut(row, archiveCuts);
    return {
      id: row.id,
      endpoint: row.endpoint,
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
      evm: {
        chainId: row.chainId,
        getLogsAutoSplittingRangeThreshold: erpcRowGetLogsThreshold(row),
        blockAvailability: {
          lower: { exactBlock: 0 },
          upper: { exactBlock: cut },
        },
        headLagToleranceBlocks: cut,
      },
    };
  }
  const isProtected = row.role === "protected";
  const blockAvailability: Record<string, unknown> = {
    lower: { exactBlock: row.blockAvailabilityLower },
  };
  if (row.role === "protected") {
    blockAvailability.upper = { exactBlock: row.blockAvailabilityUpper };
  }
  const evm: Record<string, unknown> = {
    chainId: row.chainId,
    getLogsAutoSplittingRangeThreshold: row.getLogsAutoSplittingRangeThreshold,
    blockAvailability,
  };
  if (isProtected) {
    evm.statePollerInterval =
      table.protectedStatePollerInterval ?? "5m";
  }
  const budgetId = row.rateLimitBudget;
  return {
    id: row.id,
    endpoint: row.endpoint,
    ...(budgetId != null ? { rateLimitBudget: budgetId } : {}),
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
 * Implements ADR 0022 §d–§f (scores, budgets, poller, cache, getLogs range)
 * and the protected start-window bound (correction 2026-12-20).
 * Archive rows take the newest cut per chain from `archiveCuts` (ADR 0023 §f).
 */
export function buildErpcConfig(
  table: ErpcConfigTable,
  archiveCuts?: ErpcArchiveCuts,
): Record<string, unknown> {
  if (table.upstreams.length === 0) {
    throw new Error("buildErpcConfig: upstream table is empty");
  }
  requireAtMostOneArchivePerChain(table);
  const budgetIds = new Set(table.budgets.map((b) => b.id));
  for (const row of table.upstreams) {
    if (row.role === "archive") {
      requireArchiveCut(row, archiveCuts);
      continue;
    }
    if (row.role === "protected" && row.rateLimitBudget.length === 0) {
      throw new Error(
        `buildErpcConfig: protected upstream ${row.id} requires a budget`,
      );
    }
    if (row.role === "protected") {
      requireProtectedUpper(row);
    }
    const budgetId = row.rateLimitBudget;
    if (budgetId == null) continue;
    if (!budgetIds.has(budgetId)) {
      throw new Error(
        `buildErpcConfig: upstream ${row.id} references unknown budget ${budgetId}`,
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
      // Own the wire shape preflight reads: error.data is the BaseError tree
      // with nested `cause` (ADR 0022 §h / #138). Do not rely on eRPC defaults.
      includeErrorDetails: true,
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
            // Keep low: public keyless peers cordon on burst.
            getLogsSplitConcurrency: 1,
          },
        })),
        upstreams: table.upstreams.map((row) =>
          buildUpstream(row, table, archiveCuts),
        ),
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

function protectedBudget(id: string): ErpcBudgetSpec {
  return {
    id,
    maxCount: ERPC_PROTECTED_BUDGET_MAX_COUNT,
    period: ERPC_PROTECTED_BUDGET_PERIOD,
  };
}

/**
 * Vendor identity of an eRPC upstream (ADR 0022 §b correction 2026-12-20).
 * The registrable domain of the endpoint host — one function, no second list.
 */
export function erpcVendorFromEndpoint(endpoint: string): string {
  const host = new URL(endpoint).hostname.toLowerCase();
  const labels = host.split(".").filter((label) => label.length > 0);
  if (labels.length < 2) {
    throw new Error(
      `erpcVendorFromEndpoint: host has no registrable domain: ${host}`,
    );
  }
  return labels.slice(-2).join(".");
}

/**
 * Production upstream table (ADR 0022 §b correction 2026-12-20 / #154).
 * Floors, start-window bounds and thresholds from probe admission; no secrets;
 * public keyless only. Never admits a provider that answers null/empty below
 * its floor.
 *
 * Vendor rule: no free vendor is a primary on more than one chain; two
 * primaries on the same chain do not share a vendor; no primary shares a
 * vendor with a protected row. Identity is {@link erpcVendorFromEndpoint}.
 *
 * Base Sepolia keeps one primary: publicnode (head floor). Existing rows stay
 * unchanged; thirdweb stays excluded (maintainer decision 2026-12-18).
 * Ethereum Sepolia has two primaries from different vendors: drpc and sentio.
 * Each protected Tenderly row serves the start window only. Tip never reaches
 * a protected row while a primary is registered. On Base Sepolia the band
 * between the start window and the primary floor is a named gap (#115).
 *
 * Budgets: Tenderly gateway egress is per client address across both chains →
 * one shared protected budget. Keyless primaries carry no Kargain budget
 * (ADR 0022 §d correction 2026-12-19 item 3).
 */
export const PRODUCTION_ERPC_UPSTREAM_TABLE: ErpcConfigTable = {
  budgets: [
    // Shared across both Tenderly gateway upstreams (per-address egress).
    protectedBudget("budget-tenderly-gateway"),
  ],
  upstreams: [
    // Base Sepolia — one primary (publicnode) + protected Tenderly
    {
      id: "84532-publicnode",
      endpoint: "https://base-sepolia-rpc.publicnode.com",
      chainId: 84532,
      role: "primary",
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
      blockAvailabilityUpper: 46_129_703,
      getLogsAutoSplittingRangeThreshold: 10_000,
    },
    // Ethereum Sepolia — two primaries (drpc, sentio) + protected Tenderly
    {
      id: "11155111-drpc",
      endpoint: "https://sepolia.drpc.org",
      chainId: 11155111,
      role: "primary",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
    {
      id: "11155111-sentio",
      endpoint: "https://sepolia.rpc.sentio.xyz",
      chainId: 11155111,
      role: "primary",
      blockAvailabilityLower: 0,
      getLogsAutoSplittingRangeThreshold: 100,
    },
    {
      id: "11155111-tenderly",
      endpoint: "https://sepolia.gateway.tenderly.co",
      chainId: 11155111,
      role: "protected",
      rateLimitBudget: "budget-tenderly-gateway",
      blockAvailabilityLower: 0,
      blockAvailabilityUpper: 11_592_965,
      getLogsAutoSplittingRangeThreshold: 100,
    },
  ],
};

/** Policy helper: production table chain set ⊆ writer-transport owned chains. */
export function productionTableChainIdsAgreeWithWriterTransport(): boolean {
  const owned = new Set(commercialErpcOwnedChainIds());
  return productionErpcUpstreamChainIds().every((id) => owned.has(id));
}
