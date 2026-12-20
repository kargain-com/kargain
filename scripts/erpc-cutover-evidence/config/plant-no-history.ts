/**
 * Planted eRPC config for #145 Acceptance: no upstream covers the registry
 * start block. Preflight through eRPC must be red. Not used in production.
 * Endpoints come only from the production upstream table owner.
 */
import {
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  buildErpcConfig,
  type ErpcConfigTable,
  type ErpcPrimaryRow,
} from "../../../lib/architecture/erpc-upstream-config";

function requirePrimary(id: string): ErpcPrimaryRow {
  const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find((u) => u.id === id);
  if (!row) {
    throw new Error(`plant-no-history: missing production upstream ${id}`);
  }
  if (row.role !== "primary") {
    throw new Error(`plant-no-history: ${id} is not a primary`);
  }
  return row;
}

const publicnode = requirePrimary("84532-publicnode");
const drpc = requirePrimary("11155111-drpc");

/** Head-only peers above both commercial start blocks — history removed. */
const PLANT_NO_HISTORY_TABLE: ErpcConfigTable = {
  budgets: [],
  upstreams: [
    {
      ...publicnode,
      id: "84532-publicnode-plant",
      // Keep the measured head floor (above Base Sepolia start).
      blockAvailabilityLower: publicnode.blockAvailabilityLower,
    },
    {
      ...drpc,
      id: "11155111-drpc-plant",
      // Planted floor above Ethereum Sepolia start (11_591_966).
      blockAvailabilityLower: 20_000_000,
    },
  ],
};

export default buildErpcConfig(PLANT_NO_HISTORY_TABLE);
