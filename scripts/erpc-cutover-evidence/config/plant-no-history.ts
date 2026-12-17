/**
 * Planted eRPC config for #145 Acceptance: no upstream covers the registry
 * start block. Preflight through eRPC must be red. Not used in production.
 */
import {
  ERPC_PRIMARY_BUDGET_MAX_COUNT,
  ERPC_PRIMARY_BUDGET_PERIOD,
  buildErpcConfig,
  type ErpcConfigTable,
} from "../../../lib/architecture/erpc-upstream-config";

/** Head-only peers above both commercial start blocks — history removed. */
const PLANT_NO_HISTORY_TABLE: ErpcConfigTable = {
  budgets: [
    {
      id: "budget-plant-84532",
      maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
      period: ERPC_PRIMARY_BUDGET_PERIOD,
    },
    {
      id: "budget-plant-11155111",
      maxCount: ERPC_PRIMARY_BUDGET_MAX_COUNT,
      period: ERPC_PRIMARY_BUDGET_PERIOD,
    },
  ],
  upstreams: [
    {
      id: "84532-publicnode-plant",
      endpoint: "https://base-sepolia-rpc.publicnode.com",
      chainId: 84532,
      role: "primary",
      rateLimitBudget: "budget-plant-84532",
      blockAvailabilityLower: 59_500_000,
      getLogsAutoSplittingRangeThreshold: 1_000,
    },
    {
      id: "11155111-drpc-plant",
      endpoint: "https://sepolia.drpc.org",
      chainId: 11155111,
      role: "primary",
      rateLimitBudget: "budget-plant-11155111",
      // Planted floor above Ethereum Sepolia start (11_591_966).
      blockAvailabilityLower: 20_000_000,
      getLogsAutoSplittingRangeThreshold: 100,
    },
  ],
};

export default buildErpcConfig(PLANT_NO_HISTORY_TABLE);
