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
  ERPC_PROTECTED_BUDGET_MAX_COUNT,
  erpcRowBlockAvailabilityLower,
  erpcVendorFromEndpoint,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  productionErpcUpstreamChainIds,
  productionTableChainIdsAgreeWithWriterTransport,
  type ErpcArchiveRow,
  type ErpcConfigTable,
  type ErpcPrimaryRow,
  type ErpcUpstreamRow,
} from "../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../lib/architecture/erpc-writer-transport.ts";
import { commercialIndexFromBlock } from "../scripts/lib/ponder-env.ts";
import { extractStaticImportSpecifiers } from "../scripts/lib/static-import-specifiers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "lib/architecture/erpc-upstream-config.ts");
const PRODUCTION_ENTRY = path.join(ROOT, "scripts/erpc/config/production.ts");
const BASE_SEPOLIA = 84532;

/** Vendor-rule defects on one table (ADR 0022 §b correction 2026-12-20). */
function erpcVendorRuleDefects(table: ErpcConfigTable): string[] {
  const defects: string[] = [];
  const primaries = table.upstreams.filter((r) => r.role === "primary");
  const protectedRows = table.upstreams.filter((r) => r.role === "protected");
  for (let i = 0; i < primaries.length; i++) {
    const a = primaries[i]!;
    const vendorA = erpcVendorFromEndpoint(a.endpoint);
    for (let j = i + 1; j < primaries.length; j++) {
      const b = primaries[j]!;
      if (erpcVendorFromEndpoint(b.endpoint) !== vendorA) continue;
      if (a.chainId === b.chainId) {
        defects.push(
          `primaries ${a.id} and ${b.id} on chain ${a.chainId} share vendor ${vendorA}`,
        );
      } else {
        defects.push(
          `primaries ${a.id} and ${b.id} on chains ${a.chainId} and ${b.chainId} share vendor ${vendorA}`,
        );
      }
    }
    for (const row of protectedRows) {
      if (erpcVendorFromEndpoint(row.endpoint) === vendorA) {
        defects.push(
          `primary ${a.id} shares vendor ${vendorA} with protected ${row.id}`,
        );
      }
    }
  }
  return defects;
}

function startWindowEnd(chainId: number): number {
  return (
    commercialIndexFromBlock(chainId) +
    commercialErpcGetLogsMaxAllowedRange(chainId) -
    1
  );
}

function rowCovers(row: ErpcUpstreamRow, block: number): boolean {
  if (block < erpcRowBlockAvailabilityLower(row)) return false;
  if (row.role === "protected") {
    if (
      typeof row.blockAvailabilityUpper !== "number" ||
      block > row.blockAvailabilityUpper
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Start-window bound defects (ADR 0022 correction 2026-12-20).
 * A protected row requires the recorded bound; the bound equals the last
 * block of the registry start window.
 */
function erpcProtectedStartWindowDefects(table: ErpcConfigTable): string[] {
  const defects: string[] = [];
  for (const row of table.upstreams) {
    if (row.role !== "protected") continue;
    const upper = (row as { blockAvailabilityUpper?: unknown })
      .blockAvailabilityUpper;
    if (typeof upper !== "number" || !Number.isInteger(upper)) {
      defects.push(`protected ${row.id} has no start-window bound`);
      continue;
    }
    const expected = startWindowEnd(row.chainId);
    if (upper !== expected) {
      defects.push(
        `protected ${row.id} bound ${upper} is off the start window end ${expected}`,
      );
    }
  }
  return defects;
}

function plantPrimary(
  row: Omit<ErpcPrimaryRow, "role" | "rateLimitBudget">,
): ErpcPrimaryRow {
  return { ...row, role: "primary" };
}

const ARCHIVE_CUT = 59_750_000;

function archiveRow(
  over: Partial<ErpcArchiveRow> = {},
): ErpcArchiveRow {
  return {
    id: "84532-archive",
    endpoint: "http://127.0.0.1:18548",
    chainId: BASE_SEPOLIA,
    role: "archive",
    ...over,
  };
}

function archiveTable(
  upstreams: ErpcConfigTable["upstreams"] = [archiveRow()],
): ErpcConfigTable {
  return { budgets: [], upstreams };
}

function plantProtectedTable(
  mutate: (row: Extract<ErpcUpstreamRow, { role: "protected" }>) => ErpcUpstreamRow,
): ErpcConfigTable {
  return {
    budgets: PRODUCTION_ERPC_UPSTREAM_TABLE.budgets,
    upstreams: PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.map((row) =>
      row.role === "protected" && row.chainId === BASE_SEPOLIA
        ? mutate(row)
        : row,
    ),
  };
}

describe("eRPC upstream-config policy (ADR 0022 / #144)", () => {
  it("builder imports only erpc-writer-transport", () => {
    const src = readFileSync(OWNER, "utf8");
    const specs = extractStaticImportSpecifiers(src);
    assert.deepEqual(specs, ["./erpc-writer-transport"]);
    assert.doesNotMatch(src, /commercial-active|ponder-env|PONDER_RPC/);
    assert.doesNotMatch(src, /ERPC_PRIMARY_BUDGET_/);
  });

  it("production entry default-exports buildErpcConfig(PRODUCTION table)", () => {
    const src = readFileSync(PRODUCTION_ENTRY, "utf8");
    assert.match(src, /buildErpcConfig/);
    assert.match(src, /PRODUCTION_ERPC_UPSTREAM_TABLE/);
    assert.match(src, /export default/);
  });

  it("production table: start window, head, and named Base gap; budgets match vendor scope", () => {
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
      const start = commercialIndexFromBlock(chainId);
      const end = startWindowEnd(chainId);
      const protectedCover = rows.some(
        (r) =>
          r.role === "protected" && rowCovers(r, start) && rowCovers(r, end),
      );
      assert.ok(
        protectedCover,
        `chain ${chainId} start window must be covered by a protected row`,
      );
      const primaries = rows.filter((r) => r.role === "primary");
      assert.ok(
        primaries.length >= 1,
        `${chainId} needs at least one primary`,
      );
      assert.ok(
        primaries.some((p) => !("blockAvailabilityUpper" in p)),
        `chain ${chainId} head must be covered by a primary`,
      );
      for (const primary of primaries) {
        assert.equal(primary.rateLimitBudget, undefined);
        assert.equal(
          "blockAvailabilityUpper" in primary,
          false,
          `${primary.id} is a primary and has no upper bound`,
        );
      }
      if (chainId === BASE_SEPOLIA) {
        const headFloor = Math.min(
          ...primaries.map((r) => r.blockAvailabilityLower),
        );
        const gapBlock = end + 1;
        assert.ok(
          gapBlock < headFloor,
          `Base Sepolia named gap #115 starts above the start window`,
        );
        assert.equal(
          rows.some((r) => rowCovers(r, gapBlock)),
          false,
          `Base Sepolia band ${gapBlock}..${headFloor - 1} is the named gap #115, not a covering peer`,
        );
      }
    }
    assert.deepEqual(
      erpcProtectedStartWindowDefects(PRODUCTION_ERPC_UPSTREAM_TABLE),
      [],
    );
    // Tenderly gateway upstreams share one protected budget (per-address egress).
    const tenderly = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter(
      (r): r is Extract<ErpcUpstreamRow, { role: "protected" }> =>
        r.role === "protected" && r.endpoint.includes("tenderly"),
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
    assert.equal(
      PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.some((r) => r.role === "archive"),
      false,
      "production table does not carry an archive row until the implementation",
    );
    // Keyless primaries carry no Kargain budget (§d correction 2026-12-19 item 3).
    assert.deepEqual(
      PRODUCTION_ERPC_UPSTREAM_TABLE.budgets.map((b) => b.id),
      ["budget-tenderly-gateway"],
    );
    // No thirdweb in the production table.
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      assert.doesNotMatch(row.endpoint, /thirdweb/i);
    }
    assert.equal(
      PRODUCTION_ERPC_UPSTREAM_TABLE.budgets.some(
        (b) => b.id === "budget-thirdweb",
      ),
      false,
    );
  });

  it("protected start-window bound is red when a protected row has no bound", () => {
    const planted = plantProtectedTable((row) => {
      const { blockAvailabilityUpper: _bound, ...rest } = row;
      return rest as ErpcUpstreamRow;
    });
    const defects = erpcProtectedStartWindowDefects(planted);
    assert.ok(
      defects.some((d) => d.includes("has no start-window bound")),
      `expected missing-bound defect, got: ${defects.join("; ")}`,
    );
  });

  it("protected start-window bound is red when a protected bound is off by one", () => {
    const planted = plantProtectedTable((row) => ({
      ...row,
      blockAvailabilityUpper: row.blockAvailabilityUpper + 1,
    }));
    const defects = erpcProtectedStartWindowDefects(planted);
    assert.ok(
      defects.some((d) => d.includes("is off the start window end")),
      `expected off-by-one bound defect, got: ${defects.join("; ")}`,
    );
  });

  it("vendor identity is the registrable domain of the endpoint host", () => {
    assert.equal(
      erpcVendorFromEndpoint("https://sepolia.drpc.org"),
      "drpc.org",
    );
    assert.equal(
      erpcVendorFromEndpoint("https://84532.rpc.thirdweb.com"),
      "thirdweb.com",
    );
    assert.equal(
      erpcVendorFromEndpoint("https://base-sepolia.gateway.tenderly.co"),
      "tenderly.co",
    );
    assert.equal(
      erpcVendorFromEndpoint("https://sepolia.rpc.sentio.xyz"),
      "sentio.xyz",
    );
  });

  it("production table obeys the vendor rule", () => {
    assert.deepEqual(erpcVendorRuleDefects(PRODUCTION_ERPC_UPSTREAM_TABLE), []);
  });

  it("vendor rule is red when the Ethereum Sepolia primary vendor is a Base Sepolia primary", () => {
    const ethDrpc = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
      (r) =>
        r.chainId === 11155111 &&
        r.role === "primary" &&
        erpcVendorFromEndpoint(r.endpoint) === "drpc.org",
    );
    assert.ok(ethDrpc);
    const planted: ErpcConfigTable = {
      budgets: PRODUCTION_ERPC_UPSTREAM_TABLE.budgets,
      upstreams: [
        ...PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams,
        plantPrimary({
          id: "84532-eth-primary-vendor-plant",
          endpoint: ethDrpc.endpoint,
          chainId: 84532,
          blockAvailabilityLower: 0,
          getLogsAutoSplittingRangeThreshold: 100,
        }),
      ],
    };
    const defects = erpcVendorRuleDefects(planted);
    assert.ok(
      defects.some((d) =>
        d.includes("share vendor") && d.includes("drpc.org"),
      ),
      `expected cross-chain vendor defect, got: ${defects.join("; ")}`,
    );
  });

  it("builder refuses an empty table and unknown chain ids", () => {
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
          blockAvailabilityLower: 0,
          getLogsAutoSplittingRangeThreshold: 100,
        },
      ],
    };
    assert.throws(() => buildErpcConfig(bad), /no range|not in/);
  });

  it("builder accepts a primary without a budget and refuses a protected row without one", () => {
    const primaryOnly: ErpcConfigTable = {
      budgets: [],
      upstreams: [
        {
          id: "p",
          endpoint: "http://127.0.0.1:1",
          chainId: 84532,
          role: "primary",
          blockAvailabilityLower: 0,
          getLogsAutoSplittingRangeThreshold: 100,
        },
      ],
    };
    const cfg = buildErpcConfig(primaryOnly) as {
      projects: { upstreams: { id: string; rateLimitBudget?: string }[] }[];
    };
    assert.equal(cfg.projects[0]!.upstreams[0]!.rateLimitBudget, undefined);

    assert.throws(
      () =>
        buildErpcConfig({
          budgets: [{ id: "b", maxCount: 10, period: "1h" }],
          upstreams: [
            {
              id: "h",
              endpoint: "http://127.0.0.1:1",
              chainId: 84532,
              role: "protected",
              rateLimitBudget: "",
              blockAvailabilityLower: 0,
              blockAvailabilityUpper: startWindowEnd(84532),
              getLogsAutoSplittingRangeThreshold: 100,
            },
          ],
        }),
      /requires a budget/,
    );
  });

  it("builder refuses a protected row without the start-window bound", () => {
    const planted = plantProtectedTable((row) => {
      const { blockAvailabilityUpper: _bound, ...rest } = row;
      return rest as ErpcUpstreamRow;
    });
    assert.throws(
      () => buildErpcConfig(planted),
      /requires blockAvailabilityUpper/,
    );
  });

  it("builder emits ADR 0022 §d–§f shape for the production table", () => {
    const cfg = buildErpcConfig(PRODUCTION_ERPC_UPSTREAM_TABLE) as {
      database?: unknown;
      server: { includeErrorDetails: boolean; httpPortV4: number };
      rateLimiters: {
        budgets: { id: string; rules: { maxCount: number; period: string }[] }[];
      };
      projects: {
        id: string;
        networks: {
          evm: { chainId: number; getLogsMaxAllowedRange: number };
          selectionPolicy?: unknown;
        }[];
        upstreams: {
          id: string;
          rateLimitBudget?: string;
          routing: { scoreMultipliers: { overall: number }[] };
          evm: {
            chainId: number;
            statePollerInterval?: string;
            blockAvailability: {
              lower: { exactBlock: number };
              upper?: { exactBlock: number };
            };
          };
        }[];
      }[];
    };
    assert.ok(cfg.database, "memory cache present");
    assert.equal(
      cfg.server.includeErrorDetails,
      true,
      "preflight cause tree requires owned includeErrorDetails",
    );
    assert.deepEqual(
      cfg.rateLimiters.budgets.map((b) => b.id),
      ["budget-tenderly-gateway"],
    );
    const protectedBudget = cfg.rateLimiters.budgets.find(
      (b) => b.id === "budget-tenderly-gateway",
    );
    assert.equal(
      protectedBudget?.rules[0]?.maxCount,
      ERPC_PROTECTED_BUDGET_MAX_COUNT,
    );
    assert.equal(protectedBudget?.rules[0]?.period, "1h");
    for (const net of cfg.projects[0]!.networks) {
      assert.equal(
        net.evm.getLogsMaxAllowedRange,
        commercialErpcGetLogsMaxAllowedRange(net.evm.chainId),
      );
      assert.equal(net.selectionPolicy, undefined);
    }
    for (const up of cfg.projects[0]!.upstreams) {
      const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
        (r) => r.id === up.id,
      );
      assert.ok(row);
      if (row.role === "protected") {
        assert.equal(up.evm.statePollerInterval, "5m");
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 0.2);
        assert.equal(up.rateLimitBudget, row.rateLimitBudget);
        assert.equal(
          up.evm.blockAvailability.upper?.exactBlock,
          row.blockAvailabilityUpper,
        );
      } else if (row.role === "primary") {
        assert.equal(up.evm.statePollerInterval, undefined);
        assert.equal(up.routing.scoreMultipliers[0]?.overall, 2);
        assert.equal(up.rateLimitBudget, undefined);
        assert.equal(up.evm.blockAvailability.upper, undefined);
      } else {
        assert.fail(`production table has unexpected role ${row.role}`);
      }
      assert.doesNotMatch(JSON.stringify(up), /tier:fallback|tier":"fallback/);
      assert.doesNotMatch(JSON.stringify(up), /User-Agent|user-agent/);
    }
  });

  it("never lists the null-answering Base Sepolia drpc host", () => {
    for (const row of PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams) {
      assert.doesNotMatch(row.endpoint, /base-sepolia\.drpc\.org/);
    }
  });

  it("archive row: both bounds equal the given cut, no budget, poller kept", () => {
    const cfg = buildErpcConfig(archiveTable(), {
      [BASE_SEPOLIA]: ARCHIVE_CUT,
    }) as {
      projects: {
        upstreams: {
          id: string;
          rateLimitBudget?: string;
          routing: { scoreMultipliers: { overall: number }[] };
          evm: {
            statePollerInterval?: string;
            headLagToleranceBlocks?: number;
            getLogsAutoSplittingRangeThreshold: number;
            blockAvailability: {
              lower: { exactBlock: number };
              upper?: { exactBlock: number };
            };
          };
        }[];
      }[];
    };
    const up = cfg.projects[0]!.upstreams[0]!;
    assert.equal(up.evm.blockAvailability.lower.exactBlock, 0);
    assert.equal(up.evm.blockAvailability.upper?.exactBlock, ARCHIVE_CUT);
    assert.equal(up.evm.headLagToleranceBlocks, ARCHIVE_CUT);
    assert.equal(up.rateLimitBudget, undefined);
    assert.equal(up.evm.statePollerInterval, undefined);
    assert.equal(up.routing.scoreMultipliers[0]?.overall, 0.2);
    assert.equal(
      up.evm.getLogsAutoSplittingRangeThreshold,
      commercialErpcGetLogsMaxAllowedRange(BASE_SEPOLIA),
    );
  });

  it("builder refuses an archive row without a cut for its chain", () => {
    assert.throws(
      () => buildErpcConfig(archiveTable()),
      /requires a cut for chain 84532/,
    );
  });

  it("builder refuses more than one archive row per chain", () => {
    assert.throws(
      () =>
        buildErpcConfig(
          archiveTable([
            archiveRow(),
            archiveRow({ id: "84532-archive-b" }),
          ]),
          { [BASE_SEPOLIA]: ARCHIVE_CUT },
        ),
      /at most one archive row per chain/,
    );
  });

  it("production buildErpcConfig output is unchanged without archive rows", () => {
    const withoutCuts = JSON.stringify(
      buildErpcConfig(PRODUCTION_ERPC_UPSTREAM_TABLE),
    );
    const withUnusedCuts = JSON.stringify(
      buildErpcConfig(PRODUCTION_ERPC_UPSTREAM_TABLE, {
        [BASE_SEPOLIA]: ARCHIVE_CUT,
      }),
    );
    assert.equal(withoutCuts, withUnusedCuts);
    assert.doesNotMatch(withoutCuts, /headLagToleranceBlocks/);
    assert.doesNotMatch(withoutCuts, /"archive"/);
  });
});
