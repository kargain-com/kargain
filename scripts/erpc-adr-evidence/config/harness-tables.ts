/**
 * Harness upstream tables for ADR 0022 evidence.
 * Same builder as production; only the table differs (mocks vs public endpoints).
 */
import type { ErpcConfigTable, ErpcUpstreamRow } from "../../../lib/architecture/erpc-upstream-config";

export const HARNESS_CHAIN = 84532;
/** Matches measured Base Sepolia publicnode floor (probe 2026-12-17). */
export const HARNESS_HEAD_FLOOR = 59_500_000;

const HISTORY: ErpcUpstreamRow = {
  id: "history",
  endpoint: "http://mock-history:18545",
  chainId: HARNESS_CHAIN,
  role: "history",
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 10_000,
};

const HEAD_REFUSE: ErpcUpstreamRow = {
  id: "head_refuse",
  endpoint: "http://mock-head-refuse:18546",
  chainId: HARNESS_CHAIN,
  role: "head_only",
  blockAvailabilityLower: HARNESS_HEAD_FLOOR,
  getLogsAutoSplittingRangeThreshold: 1_000,
};

const HEAD_EMPTY: ErpcUpstreamRow = {
  id: "head_empty",
  endpoint: "http://mock-head-empty:18549",
  chainId: HARNESS_CHAIN,
  role: "head_only",
  blockAvailabilityLower: 0,
  getLogsAutoSplittingRangeThreshold: 1_000,
  // Prefer empty peer so the plant wins routing (writer-client assertion).
  scoreOverall: 5,
};

/** Design path: history + explicit-refuse head peer, production budgets/cache. */
export function harnessDesignTable(): ErpcConfigTable {
  return {
    upstreams: [HISTORY, HEAD_REFUSE],
  };
}

/** P1: head_refuse floor configured below its true floor. */
export function harnessPlantLowFloorTable(): ErpcConfigTable {
  return {
    upstreams: [
      HISTORY,
      { ...HEAD_REFUSE, blockAvailabilityLower: 0 },
    ],
  };
}

/** P2: admit an upstream that answers empty eth_getLogs below its floor. */
export function harnessPlantEmptyLogsTable(): ErpcConfigTable {
  return {
    upstreams: [HISTORY, HEAD_EMPTY],
  };
}

/** P3: cache disabled — start after history stop must fail. */
export function harnessPlantCacheDisabledTable(): ErpcConfigTable {
  return {
    upstreams: [HISTORY, HEAD_REFUSE],
    cacheEnabled: false,
  };
}

/** Design: exhausted history budget refuses rather than forwarding. */
export function harnessBudgetExhaustTable(): ErpcConfigTable {
  return {
    upstreams: [{ ...HISTORY, scoreOverall: 2 }],
    historyBudgetMaxCount: 2,
    historyBudgetPeriod: "1m",
    cacheEnabled: false,
  };
}
