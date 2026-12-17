/**
 * Policy: commercial eRPC upstream table + builder owned once
 * (lib/architecture/erpc-upstream-config.ts). Production and harness differ
 * only by the table. Builder imports only erpc-writer-transport.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildErpcConfig,
  ERPC_UPSTREAM_USER_AGENT,
  ERPC_PRIMARY_BUDGET_MAX_COUNT,
  ERPC_PROTECTED_BUDGET_MAX_COUNT,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  productionErpcUpstreamChainIds,
  productionTableChainIdsAgreeWithWriterTransport,
  type ErpcConfigTable,
} from "../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../lib/architecture/erpc-writer-transport.ts";
import { extractStaticImportSpecifiers } from "../scripts/lib/static-import-specifiers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "lib/architecture/erpc-upstream-config.ts");
const PRODUCTION_ENTRY = path.join(ROOT, "scripts/erpc/config/production.ts");

describe("eRPC upstream-config policy (ADR 0022 / #144)", () => {
  it("builder imports only erpc-writer-transport", () => {
    const src = readFileSync(OWNER, "utf8");
    const specs = extractStaticImportSpecifiers(src);
    assert.deepEqual(specs, ["./erpc-writer-transport"]);
    assert.doesNotMatch(src, /commercial-active|ponder-env|PONDER_RPC/);
  });

  it("production entry default-exports buildErpcConfig(PRODUCTION table)", () => {
    const src = readFileSync(PRODUCTION_ENTRY, "utf8");
    assert.match(src, /buildErpcConfig/);
    assert.match(src, /PRODUCTION_ERPC_UPSTREAM_TABLE/);
    assert.match(src, /export default/);
  });

  it("production table: every chain has a covering peer; budgets match vendor scope", () => {
    assert.equal(productionTableChainIdsAgreeWithWriterTransport(), true);
    const byChain = new Map<
      number,
      (typeof PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams)[number][]
    >();
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      const list = byChain.get(row.chainId) ?? [];
      byChain.set(row.chainId, [...list, row]);
    }
    for (const chainId of productionErpcUpstreamChainIds()) {
      const rows = byChain.get(chainId) ?? [];
      const covering = rows.filter((r) => r.blockAvailabilityLower === 0);
      assert.ok(
        covering.length >= 1,
        `chain ${chainId} needs a floor-0 covering upstream`,
      );
      const primaries = rows.filter((r) => r.role === "primary");
      assert.ok(primaries.length >= 1, `chain ${chainId} needs a primary`);
    }
    // Tenderly gateway upstreams share one protected budget (per-address egress).
    const tenderly = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter((r) =>
      r.endpoint.includes("tenderly"),
    );
    assert.ok(tenderly.length >= 2, "both chains use Tenderly gateway");
    const tenderlyBudgets = new Set(tenderly.map((r) => r.rateLimitBudget));
    assert.equal(
      tenderlyBudgets.size,
      1,
      "Tenderly upstreams must share one budget id",
    );
    for (const row of tenderly) {
      assert.equal(row.role, "protected");
    }
    // Each commercial chain has two primaries from different vendors (ADR §b).
    for (const chainId of [84532, 11155111] as const) {
      const primaries = (byChain.get(chainId) ?? []).filter(
        (r) => r.role === "primary",
      );
      assert.ok(primaries.length >= 2, `${chainId} needs ≥2 primaries`);
      const vendors = new Set(
        primaries.map((r) => {
          const h = new URL(r.endpoint).hostname;
          if (h.includes("thirdweb")) return "thirdweb";
          if (h.includes("publicnode")) return "publicnode";
          if (h.includes("drpc")) return "drpc";
          return h;
        }),
      );
      assert.ok(vendors.size >= 2, `${chainId} primaries from different vendors`);
    }
    // thirdweb upstreams share one primary budget (same Cloudflare edge).
    const thirdweb = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter((r) =>
      r.endpoint.includes("thirdweb"),
    );
    assert.ok(thirdweb.length >= 2, "both chains use thirdweb");
    assert.equal(
      new Set(thirdweb.map((r) => r.rateLimitBudget)).size,
      1,
      "thirdweb upstreams must share one budget id",
    );
  });

  it("builder refuses an empty table, empty budgets, and unknown chain ids", () => {
    assert.throws(
      () => buildErpcConfig({ upstreams: [], budgets: [] }),
      /empty/,
    );
    const bad: ErpcConfigTable = {
      budgets: [
        { id: "b", maxCount: 10, period: "1h" },
      ],
      upstreams: [
        {
          id: "x",
          endpoint: "http://127.0.0.1:1",
          chainId: 1,
          role: "primary",
          rateLimitBudget: "b",
          blockAvailabilityLower: 0,
          getLogsAutoSplittingRangeThreshold: 100,
        },
      ],
    };
    assert.throws(() => buildErpcConfig(bad), /no range|not in/);
  });

  it("builder emits ADR 0022 §d–§f shape for the production table", () => {
    const cfg = buildErpcConfig(PRODUCTION_ERPC_UPSTREAM_TABLE) as {
      database?: unknown;
      rateLimiters: {
        budgets: { id: string; rules: { maxCount: number; period: string }[] }[];
      };
      projects: {
        id: string;
        networks: { evm: { chainId: number; getLogsMaxAllowedRange: number } }[];
        upstreams: {
          id: string;
          rateLimitBudget: string;
          routing: { scoreMultipliers: { overall: number }[] };
          jsonRpc: { headers: { "User-Agent": string } };
          evm: {
            chainId: number;
            statePollerInterval?: string;
            blockAvailability: { lower: { exactBlock: number } };
          };
        }[];
      }[];
    };
    assert.ok(cfg.database, "memory cache present");
    assert.doesNotMatch(
      ERPC_UPSTREAM_USER_AGENT,
      /erpc/i,
      "upstream UA must not contain erpc (Cloudflare 403)",
    );
    const protectedBudget = cfg.rateLimiters.budgets.find(
      (b) => b.id === "budget-tenderly-gateway",
    );
    assert.equal(
      protectedBudget?.rules[0]?.maxCount,
      ERPC_PROTECTED_BUDGET_MAX_COUNT,
    );
    assert.equal(protectedBudget?.rules[0]?.period, "1h");
    const primaryBudget = cfg.rateLimiters.budgets.find(
      (b) => b.id === "budget-thirdweb",
    );
    assert.equal(
      primaryBudget?.rules[0]?.maxCount,
      ERPC_PRIMARY_BUDGET_MAX_COUNT,
    );
    for (const net of cfg.projects[0]!.networks) {
      assert.equal(
        net.evm.getLogsMaxAllowedRange,
        commercialErpcGetLogsMaxAllowedRange(net.evm.chainId),
      );
    }
    for (const up of cfg.projects[0]!.upstreams) {
      const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
        (r) => r.id === up.id,
      );
      assert.ok(row);
      if (row.role === "protected") {
        assert.equal(up.evm.statePollerInterval, "5m");
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 0.2);
      } else {
        assert.equal(up.evm.statePollerInterval, undefined);
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 2);
      }
      assert.equal(up.rateLimitBudget, row.rateLimitBudget);
      assert.equal(
        up.jsonRpc.headers["User-Agent"],
        ERPC_UPSTREAM_USER_AGENT,
      );
      assert.doesNotMatch(JSON.stringify(up), /tier:fallback|tier":"fallback/);
    }
  });

  it("never lists the null-answering Base Sepolia drpc host", () => {
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      assert.doesNotMatch(row.endpoint, /base-sepolia\.drpc\.org/);
    }
  });
});
