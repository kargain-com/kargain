/**
 * Shared eRPC config builder for ADR 0022 evidence profiles.
 * Imports writer-facing range from the sole owner (no YAML generation).
 */
import { commercialErpcGetLogsMaxAllowedRange } from "../../../lib/architecture/erpc-writer-transport";

export const CHAIN = 84532;
export const RANGE = commercialErpcGetLogsMaxAllowedRange(CHAIN);
export const HEAD_FLOOR = 59_000_000;

export type EvidenceProfile =
  | "design"
  | "plant-low-floor"
  | "plant-empty-logs"
  | "plant-cache-disabled"
  | "budget-exhaust";

type BuildOpts = {
  profile: EvidenceProfile;
  /** History state poller interval (production decision: 5m). */
  historyStatePollerInterval: string;
  historyBudgetMaxCount: number;
  historyBudgetPeriod: string;
  includeHeadRefuse: boolean;
  includeHeadEmpty: boolean;
  historyOnly: boolean;
  headFloor: number;
  cacheEnabled: boolean;
  historyScore: number;
};

function memoryCache(): Record<string, unknown> | undefined {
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

function upstreams(opts: BuildOpts): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = [
    {
      id: "history",
      endpoint: "http://mock-history:18545",
      rateLimitBudget: "history-budget",
      rateLimitAutoTune: { enabled: false },
      routing: {
        scoreMultipliers: [
          {
            network: "*",
            method: "*",
            overall: opts.historyScore,
          },
        ],
      },
      evm: {
        chainId: CHAIN,
        statePollerInterval: opts.historyStatePollerInterval,
        getLogsAutoSplittingRangeThreshold: 10_000,
        blockAvailability: {
          lower: { exactBlock: 0 },
        },
      },
    },
  ];

  if (opts.includeHeadRefuse) {
    list.push({
      id: "head_refuse",
      endpoint: "http://mock-head-refuse:18546",
      rateLimitBudget: "head-budget",
      rateLimitAutoTune: { enabled: false },
      routing: {
        scoreMultipliers: [
          {
            network: "*",
            method: "*",
            overall: 2,
          },
        ],
      },
      evm: {
        chainId: CHAIN,
        getLogsAutoSplittingRangeThreshold: 1000,
        blockAvailability: {
          lower: { exactBlock: opts.headFloor },
        },
      },
    });
  }

  if (opts.includeHeadEmpty) {
    list.push({
      id: "head_empty",
      endpoint: "http://mock-head-empty:18549",
      rateLimitBudget: "head-budget",
      rateLimitAutoTune: { enabled: false },
      routing: {
        scoreMultipliers: [
          {
            network: "*",
            method: "*",
            overall: 5,
          },
        ],
      },
      evm: {
        chainId: CHAIN,
        getLogsAutoSplittingRangeThreshold: 1000,
        blockAvailability: {
          lower: { exactBlock: 0 },
        },
      },
    });
  }

  return list;
}

/** Build a default-exportable eRPC config object for one evidence profile. */
export function buildEvidenceConfig(opts: BuildOpts): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    logLevel: "warn",
    server: {
      httpHostV4: "0.0.0.0",
      httpPortV4: 4000,
      maxTimeout: "30s",
    },
    metrics: { enabled: false },
    rateLimiters: {
      budgets: [
        {
          id: "history-budget",
          rules: [
            {
              method: "*",
              maxCount: opts.historyBudgetMaxCount,
              period: opts.historyBudgetPeriod, // e.g. "1h"
            },
          ],
        },
        {
          id: "head-budget",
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
        id: "main",
        networks: [
          {
            architecture: "evm",
            evm: {
              chainId: CHAIN,
              getLogsMaxAllowedRange: RANGE,
              getLogsSplitOnError: true,
              getLogsSplitConcurrency: 4,
            },
          },
        ],
        upstreams: upstreams(opts),
      },
    ],
  };

  if (opts.cacheEnabled) {
    cfg.database = memoryCache();
  }

  return cfg;
}

export function designOpts(
  overrides: Partial<BuildOpts> = {},
): BuildOpts {
  return {
    profile: "design",
    historyStatePollerInterval: "5m",
    historyBudgetMaxCount: 144,
    historyBudgetPeriod: "1h",
    includeHeadRefuse: true,
    includeHeadEmpty: false,
    historyOnly: false,
    headFloor: HEAD_FLOOR,
    cacheEnabled: true,
    historyScore: 0.2,
    ...overrides,
  };
}
