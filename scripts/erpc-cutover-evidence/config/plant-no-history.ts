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

function requirePrimaryForChain(chainId: number): ErpcPrimaryRow {
  const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
    (u) => u.chainId === chainId && u.role === "primary",
  );
  if (!row) {
    throw new Error(`plant-no-history: missing production primary for ${chainId}`);
  }
  if (row.role !== "primary") {
    throw new Error(`plant-no-history: ${chainId} row is not a primary`);
  }
  return row;
}

const basePrimary = requirePrimaryForChain(84532);
const ethPrimary = requirePrimaryForChain(11155111);

/** Head-only peers above both commercial start blocks — history removed. */
const PLANT_NO_HISTORY_TABLE: ErpcConfigTable = {
  budgets: [],
  upstreams: [
    {
      ...basePrimary,
      id: "84532-primary-plant",
      // Planted floor above Base Sepolia start (46_119_704).
      blockAvailabilityLower: 59_500_000,
    },
    {
      ...ethPrimary,
      id: "11155111-primary-plant",
      // Planted floor above Ethereum Sepolia start (11_591_966).
      blockAvailabilityLower: 20_000_000,
    },
  ],
};

export default buildErpcConfig(PLANT_NO_HISTORY_TABLE);
