/**
 * Harness upstream tables for ADR 0022 evidence.
 * Same builder as production; only the table differs (mocks vs public endpoints).
 * Roles: primary (tip) vs protected (tight budget) — ADR 0022 §b/§d correction 2026-12-17.
 * Keyless primaries carry no Kargain budget (§d correction 2026-12-19 item 3).
 */
import {
  ERPC_PROTECTED_BUDGET_MAX_COUNT,
  ERPC_PROTECTED_BUDGET_PERIOD,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  type ErpcArchiveCuts,
  type ErpcArchiveRow,
  type ErpcBudgetSpec,
  type ErpcConfigTable,
  type ErpcPrimaryRow,
  type ErpcProtectedRow,
} from "../../../lib/architecture/erpc-upstream-config";

export const HARNESS_CHAIN = 84532;
/** Matches measured Base Sepolia publicnode floor (probe 2026-12-17). */
export const HARNESS_HEAD_FLOOR = 59_500_000;
/**
 * Harness archive cut: above the head floor, as in production, and below the
 * mock head (`HARNESS_HEAD_FLOOR + 1_000_000`). Close enough to the floor that
 * a writer-range `eth_getLogs` can run from below the floor to above the cut.
 */
export const HARNESS_ARCHIVE_CUT = 59_501_000;

const BUDGET_PROTECTED = "budget-protected";

const designBudgets: ErpcBudgetSpec[] = [
  {
    id: BUDGET_PROTECTED,
    maxCount: ERPC_PROTECTED_BUDGET_MAX_COUNT,
    period: ERPC_PROTECTED_BUDGET_PERIOD,
  },
];

/** Full-history primary (tip + start). */
const PRIMARY_A: ErpcPrimaryRow = {
  id: "primary_a",
  endpoint: "http://mock-primary-a:18545",
  chainId: HARNESS_CHAIN,
  role: "primary",
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 10_000,
};

/** Head-floor primary (tip above floor; explicit refuse below). */
const PRIMARY_B: ErpcPrimaryRow = {
  id: "primary_b",
  endpoint: "http://mock-primary-b:18546",
  chainId: HARNESS_CHAIN,
  role: "primary",
  blockAvailabilityLower: HARNESS_HEAD_FLOOR,
  getLogsAutoSplittingRangeThreshold: 1_000,
  // Slightly above primary_a so tip/by-hash try this peer first (fail-open proof).
  scoreOverall: 2.1,
};

function productionProtectedUpper(chainId: number): number {
  const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
    (r) => r.role === "protected" && r.chainId === chainId,
  );
  if (row == null || row.role !== "protected") {
    throw new Error(
      `harness-tables: no production protected row for chain ${chainId}`,
    );
  }
  return row.blockAvailabilityUpper;
}

/** Protected start-window peer (tight budget; no tip while primaries healthy). */
const PROTECTED: ErpcProtectedRow = {
  id: "protected",
  endpoint: "http://mock-protected:18547",
  chainId: HARNESS_CHAIN,
  role: "protected",
  rateLimitBudget: BUDGET_PROTECTED,
  blockAvailabilityLower: 0,
  blockAvailabilityUpper: productionProtectedUpper(HARNESS_CHAIN),
  getLogsAutoSplittingRangeThreshold: 10_000,
};

const HEAD_EMPTY: ErpcPrimaryRow = {
  id: "head_empty",
  endpoint: "http://mock-head-empty:18549",
  chainId: HARNESS_CHAIN,
  role: "primary",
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
    budgets: [],
    upstreams: [PRIMARY_B],
    cacheEnabled: false,
  };
}

/** The real archive server (`scripts/history-archive/server.ts`) on the harness served set. */
const ARCHIVE: ErpcArchiveRow = {
  id: "archive",
  endpoint: `http://history-archive:18548/${HARNESS_CHAIN}`,
  chainId: HARNESS_CHAIN,
  role: "archive",
};

/** Stub that answers `latest` with the cut: the P4 planted server defect only. */
const ARCHIVE_LATEST_CUT_STUB: ErpcArchiveRow = {
  id: "archive",
  endpoint: "http://mock-archive:18548",
  chainId: HARNESS_CHAIN,
  role: "archive",
};

/** Base Sepolia archive pool: one head-floor primary plus the archive server. */
export function harnessArchiveTable(): ErpcConfigTable {
  return {
    budgets: [],
    upstreams: [PRIMARY_B, ARCHIVE],
    // Finalized cache would serve `latest` after the primary stops.
    cacheEnabled: false,
  };
}

/** Same pool with the archive replaced by the latest-is-cut stub (P4). */
export function harnessArchiveLatestCutStubTable(): ErpcConfigTable {
  return { ...harnessArchiveTable(), upstreams: [PRIMARY_B, ARCHIVE_LATEST_CUT_STUB] };
}

/** Harness cut per chain; the builder input, not a row field (ADR 0023 §f). */
export function harnessArchiveCuts(): ErpcArchiveCuts {
  return { [HARNESS_CHAIN]: HARNESS_ARCHIVE_CUT };
}
