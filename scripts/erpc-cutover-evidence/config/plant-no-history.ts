/**
 * Planted eRPC config for #145 Acceptance: no upstream covers the registry
 * start block. Preflight through eRPC must be red. Not used in production.
 * Endpoints come only from the production upstream table owner.
 */
import {
  ERPC_PRIMARY_BUDGET_MAX_COUNT,
  ERPC_PRIMARY_BUDGET_PERIOD,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  buildErpcConfig,
  type ErpcConfigTable,
  type ErpcUpstreamRow,
} from "../../../lib/architecture/erpc-upstream-config";

function requireUpstream(id: string): ErpcUpstreamRow {
  const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find((u) => u.id === id);
  if (!row) {
    throw new Error(`plant-no-history: missing production upstream ${id}`);
  }
  return row;
}

const publicnode = requireUpstream("84532-publicnode");
const drpc = requireUpstream("11155111-drpc");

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
      ...publicnode,
      id: "84532-publicnode-plant",
      rateLimitBudget: "budget-plant-84532",
      // Keep the measured head floor (above Base Sepolia start).
      blockAvailabilityLower: publicnode.blockAvailabilityLower,
    },
    {
      ...drpc,
      id: "11155111-drpc-plant",
      rateLimitBudget: "budget-plant-11155111",
      // Planted floor above Ethereum Sepolia start (11_591_966).
      blockAvailabilityLower: 20_000_000,
    },
  ],
};

export default buildErpcConfig(PLANT_NO_HISTORY_TABLE);
