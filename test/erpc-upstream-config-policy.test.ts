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

  it("production table covers every writer-transport chain; no sole shared history vendor", () => {
    assert.equal(productionTableChainIdsAgreeWithWriterTransport(), true);
    const byChain = new Map<number, typeof PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams>();
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      const list = byChain.get(row.chainId) ?? [];
      byChain.set(row.chainId, [...list, row]);
    }
    for (const chainId of productionErpcUpstreamChainIds()) {
      const rows = byChain.get(chainId) ?? [];
      const history = rows.filter((r) => r.role === "history");
      assert.ok(history.length >= 1, `chain ${chainId} needs history`);
      const hosts = history.map((r) => new URL(r.endpoint).hostname);
      const vendors = new Set(
        hosts.map((h) => {
          if (h.includes("tenderly")) return "tenderly";
          if (h.includes("thirdweb")) return "thirdweb";
          if (h.includes("drpc")) return "drpc";
          if (h.includes("publicnode")) return "publicnode";
          if (h.includes("base.org")) return "base";
          return h;
        }),
      );
      assert.ok(
        vendors.size >= 1,
        `chain ${chainId} history vendors`,
      );
    }
    // No two chains share one free vendor as their *only* history source.
    const soleVendors: string[] = [];
    for (const chainId of productionErpcUpstreamChainIds()) {
      const history = (byChain.get(chainId) ?? []).filter(
        (r) => r.role === "history",
      );
      const vendors = [
        ...new Set(
          history.map((r) => {
            const h = new URL(r.endpoint).hostname;
            if (h.includes("tenderly")) return "tenderly";
            if (h.includes("thirdweb")) return "thirdweb";
            if (h.includes("drpc")) return "drpc";
            return h;
          }),
        ),
      ];
      if (vendors.length === 1) soleVendors.push(vendors[0]!);
    }
    assert.equal(
      new Set(soleVendors).size,
      soleVendors.length,
      `sole history vendors must be unique across chains; got ${soleVendors.join(",")}`,
    );
  });

  it("builder refuses an empty table and unknown chain ids", () => {
    assert.throws(
      () => buildErpcConfig({ upstreams: [] }),
      /empty/,
    );
    const bad: ErpcConfigTable = {
      upstreams: [
        {
          id: "x",
          endpoint: "http://127.0.0.1:1",
          chainId: 1,
          role: "history",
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
      rateLimiters: { budgets: { id: string; rules: { maxCount: number; period: string }[] }[] };
      projects: {
        id: string;
        networks: { evm: { chainId: number; getLogsMaxAllowedRange: number } }[];
        upstreams: {
          id: string;
          rateLimitBudget: string;
          routing: { scoreMultipliers: { overall: number }[] };
          evm: {
            chainId: number;
            statePollerInterval?: string;
            blockAvailability: { lower: { exactBlock: number } };
          };
        }[];
      }[];
    };
    assert.ok(cfg.database, "memory cache present");
    const historyBudget = cfg.rateLimiters.budgets.find(
      (b) => b.id === "history-budget",
    );
    assert.equal(historyBudget?.rules[0]?.maxCount, 144);
    assert.equal(historyBudget?.rules[0]?.period, "1h");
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
      if (row.role === "history") {
        assert.equal(up.evm.statePollerInterval, "5m");
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 0.2);
        assert.equal(up.rateLimitBudget, "history-budget");
      } else {
        assert.equal(up.evm.statePollerInterval, undefined);
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 2);
        assert.equal(up.rateLimitBudget, "head-budget");
      }
      assert.doesNotMatch(JSON.stringify(up), /tier:fallback|tier":"fallback/);
    }
  });

  it("never lists the null-answering Base Sepolia drpc host", () => {
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      assert.doesNotMatch(row.endpoint, /base-sepolia\.drpc\.org/);
    }
  });
});
