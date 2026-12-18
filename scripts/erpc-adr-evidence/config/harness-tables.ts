/**
 * Harness upstream tables for ADR 0022 evidence.
 * Same builder as production; only the table differs (mocks vs public endpoints).
 * Roles: primary (tip) vs protected (tight budget) — ADR 0022 §b/§d correction 2026-12-17.
 */
import {
  ERPC_PRIMARY_BUDGET_MAX_COUNT,
  ERPC_PRIMARY_BUDGET_PERIOD,
  ERPC_PROTECTED_BUDGET_MAX_COUNT,
  ERPC_PROTECTED_BUDGET_PERIOD,
  type ErpcBudgetSpec,
  type ErpcConfigTable,
  type ErpcUpstreamRow,
} from "../../../lib/architecture/erpc-upstream-config";

export const HARNESS_CHAIN = 84532;
/** Matches measured Base Sepolia publicnode floor (probe 2026-12-17). */
export const HARNESS_HEAD_FLOOR = 59_500_000;

const BUDGET_PRIMARY_A = "budget-primary-a";
const BUDGET_PRIMARY_B = "budget-primary-b";
const BUDGET_PROTECTED = "budget-protected";

const designBudgets: ErpcBudgetSpec[] = [
  {
    id: BUDGET_PRIMARY_A,
    maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
    period: ERPC_PRIMARY_BUDGET_PERIOD,
  },
  {
    id: BUDGET_PRIMARY_B,
    maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
    period: ERPC_PRIMARY_BUDGET_PERIOD,
  },
  {
    id: BUDGET_PROTECTED,
    maxCount: ERPC_PROTECTED_BUDGET_MAX_COUNT,
    period: ERPC_PROTECTED_BUDGET_PERIOD,
  },
];

/** Full-history primary (tip + start). */
const PRIMARY_A: ErpcUpstreamRow = {
  id: "primary_a",
  endpoint: "http://mock-primary-a:18545",
  chainId: HARNESS_CHAIN,
  role: "primary",
  rateLimitBudget: BUDGET_PRIMARY_A,
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 10_000,
};

/** Head-floor primary (tip above floor; explicit refuse below). */
const PRIMARY_B: ErpcUpstreamRow = {
  id: "primary_b",
  endpoint: "http://mock-primary-b:18546",
  chainId: HARNESS_CHAIN,
  role: "primary",
  rateLimitBudget: BUDGET_PRIMARY_B,
  blockAvailabilityLower: HARNESS_HEAD_FLOOR,
  getLogsAutoSplittingRangeThreshold: 1_000,
  // Slightly above primary_a so tip/by-hash try this peer first (fail-open proof).
  scoreOverall: 2.1,
};

/** Protected full-history peer (tight budget; no tip while primaries healthy). */
const PROTECTED: ErpcUpstreamRow = {
  id: "protected",
  endpoint: "http://mock-protected:18547",
  chainId: HARNESS_CHAIN,
  role: "protected",
  rateLimitBudget: BUDGET_PROTECTED,
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 10_000,
};

const HEAD_EMPTY: ErpcUpstreamRow = {
  id: "head_empty",
  endpoint: "http://mock-head-empty:18549",
  chainId: HARNESS_CHAIN,
  role: "primary",
  rateLimitBudget: BUDGET_PRIMARY_B,
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 1_000,
  scoreOverall: 5,
};

/** Design path: two primaries + protected. */
export function harnessDesignTable(): ErpcConfigTable {
  return {
    budgets: designBudgets,
    upstreams: [PRIMARY_A, PRIMARY_B, PROTECTED],
  };
}

/** P1: primary_b floor configured below its true floor. */
export function harnessPlantLowFloorTable(): ErpcConfigTable {
  return {
    budgets: designBudgets,
    upstreams: [
      PRIMARY_A,
      { ...PRIMARY_B, blockAvailabilityLower: 0 },
      PROTECTED,
    ],
  };
}

/** P2: admit an upstream that answers empty eth_getLogs below its floor. */
export function harnessPlantEmptyLogsTable(): ErpcConfigTable {
  return {
    budgets: designBudgets,
    upstreams: [PRIMARY_A, HEAD_EMPTY, PROTECTED],
  };
}

/** P3: cache disabled — start after covering history stop must fail. */
export function harnessPlantCacheDisabledTable(): ErpcConfigTable {
  return {
    budgets: designBudgets,
    upstreams: [PRIMARY_A, PRIMARY_B, PROTECTED],
    cacheEnabled: false,
  };
}

/** Design: exhausted protected budget refuses rather than forwarding. */
export function harnessBudgetExhaustTable(): ErpcConfigTable {
  return {
    budgets: [
      {
        id: BUDGET_PROTECTED,
        maxCount: 2,
        period: "1m",
      },
    ],
    upstreams: [
      {
        ...PROTECTED,
        // Sole upstream so tip/start hit the protected budget.
        scoreOverall: 2,
        role: "protected",
      },
    ],
    cacheEnabled: false,
  };
}

/**
 * 18 Dec shape: spent protected budget plus a head-only primary below its
 * floor — budget must win over missing when classifying preflight.
 */
export function harnessBudgetPlusFloorTable(): ErpcConfigTable {
  return {
    budgets: [
      {
        id: BUDGET_PROTECTED,
        maxCount: 2,
        period: "1m",
      },
      {
        id: BUDGET_PRIMARY_B,
        maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
        period: ERPC_PRIMARY_BUDGET_PERIOD,
      },
    ],
    upstreams: [
      {
        ...PROTECTED,
        scoreOverall: 2,
      },
      PRIMARY_B,
    ],
    cacheEnabled: false,
  };
}

/** Every asked upstream is head-only below the start — pure missing history. */
export function harnessMissingHistoryOnlyTable(): ErpcConfigTable {
  return {
    budgets: [
      {
        id: BUDGET_PRIMARY_B,
        maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
        period: ERPC_PRIMARY_BUDGET_PERIOD,
      },
    ],
    upstreams: [PRIMARY_B],
    cacheEnabled: false,
  };
}
