/**
 * Gate map: each test file belongs to exactly one targeted test:* group.
 * Opt-in gates (test:vincent:live) and Hardhat∩verify dual-home are named.
 *
 * Unit G2: every suite under test/ is CI-reachable ∪ TOOLCHAIN ∪ deploy-machine.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AREA_GATE_MAP,
  AREA_KEYS,
  CI_GATE_SCRIPTS,
  DEPLOY_MACHINE_VERIFY_SUITES,
  GATE_PREREQUISITES,
  TOOLCHAIN_GATES,
  areaGatesInCiOrder,
  ciGatesInCiOrder,
  ciYamlGateOrderMismatch,
  findAreaMembershipHoles,
  findCiReachabilityHoles,
  fullGateSet,
  type AreaGateEntry,
  type AreaKey,
} from "../lib/architecture/ci-verify-partition.ts";
import { listTestSuiteFiles } from "../lib/architecture/hardhat-test-suites.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = path.join(ROOT, "test");
const PKG = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
) as { scripts: Record<string, string> };

/** Mirrors docs/engineering/gates.md change-type rows (targeted ship gates). */
export const TARGETED_GATE_SCRIPTS = [
  "test:verify",
  "test:commerce-ui",
  "test:bridge",
  "test:svm",
  "test:svm-stand",
  "test:passport-ui",
  "test:verifier",
  "test:ponder",
  "test:svm-ingest",
  "test:listing",
  "test:metadata",
  "test:trust",
  "test:records",
  "test:confirm-status",
  "test:geo",
  "test:nostr",
  "test:messaging",
  "test:notifications",
  "test:vincent-commons",
  "test:vin-insight",
  "test:vin-assist",
  "test:vincent",
  "test:unit",
  "test:e2e",
] as const;

/** Same file may appear in a targeted gate plus this opt-in gate. */
const OPT_IN_GATE_SCRIPTS = ["test:vincent:live"] as const;

const TEST_FILE_RE = /test\/[^\s]+\.test\.ts/g;

function parseTestFiles(scriptBody: string): string[] {
  const matches = scriptBody.match(TEST_FILE_RE);
  return matches ?? [];
}

export type GateMembership = Map<string, Set<string>>;

export function buildGateMembership(
  scripts: Record<string, string>,
  gateNames: readonly string[],
): GateMembership {
  const membership: GateMembership = new Map();
  for (const gate of gateNames) {
    const body = scripts[gate];
    if (body == null) continue;
    for (const file of parseTestFiles(body)) {
      if (!membership.has(file)) membership.set(file, new Set());
      membership.get(file)!.add(gate);
    }
  }
  return membership;
}

export function findDualTargetedMembership(
  membership: GateMembership,
): Array<{ file: string; gates: string[] }> {
  const dual: Array<{ file: string; gates: string[] }> = [];
  for (const [file, gates] of membership) {
    if (gates.size >= 2) {
      dual.push({ file, gates: [...gates].sort() });
    }
  }
  return dual.sort((a, b) => a.file.localeCompare(b.file));
}

describe("gate membership policy", () => {
  it("no test file belongs to two targeted groups", () => {
    const membership = buildGateMembership(PKG.scripts, TARGETED_GATE_SCRIPTS);
    const dual = findDualTargetedMembership(membership);
    assert.deepEqual(
      dual,
      [],
      dual.length
        ? `Dual targeted membership (one owner per file):\n${dual
            .map((d) => `${d.file} → ${d.gates.join(" + ")}`)
            .join("\n")}`
        : undefined,
    );
  });

  it("opt-in test:vincent:live may share vincent-integration with test:vincent", () => {
    const targeted = buildGateMembership(PKG.scripts, ["test:vincent"]);
    const liveBody = PKG.scripts["test:vincent:live"];
    assert.ok(liveBody);
    const liveFiles = parseTestFiles(liveBody);
    assert.deepEqual(liveFiles, ["test/vincent-integration.test.ts"]);
    const targetedGates = targeted.get("test/vincent-integration.test.ts");
    assert.ok(targetedGates?.has("test:vincent"));
    void OPT_IN_GATE_SCRIPTS;
  });

  it("constructed violation: dual membership is detected", () => {
    const membership: GateMembership = new Map([
      ["test/example.test.ts", new Set(["test:ponder", "test:verify"])],
    ]);
    const dual = findDualTargetedMembership(membership);
    assert.equal(dual.length, 1);
    assert.equal(dual[0]?.file, "test/example.test.ts");
    assert.deepEqual(dual[0]?.gates, ["test:ponder", "test:verify"]);
  });

  it("constructed control: single membership passes", () => {
    const membership: GateMembership = new Map([
      ["test/example.test.ts", new Set(["test:ponder"])],
    ]);
    assert.deepEqual(findDualTargetedMembership(membership), []);
  });

  it("every suite is CI-reachable ∪ TOOLCHAIN ∪ deploy-machine", () => {
    const all = listTestSuiteFiles(TEST_DIR);
    const holes = findCiReachabilityHoles({
      allTestFiles: all,
      scripts: PKG.scripts,
    });
    assert.deepEqual(
      holes,
      [],
      holes.length
        ? `CI reachability holes:\n${holes.map((h) => h.file).join("\n")}`
        : undefined,
    );
    // Owner enumerators stay wired.
    assert.ok(CI_GATE_SCRIPTS.includes("test:ci"));
    assert.ok(CI_GATE_SCRIPTS.includes("test:unit"));
    assert.ok(CI_GATE_SCRIPTS.includes("test"));
    assert.ok("test:svm-ingest" in TOOLCHAIN_GATES);
    assert.ok("test:e2e" in TOOLCHAIN_GATES);
    assert.equal(DEPLOY_MACHINE_VERIFY_SUITES.length, 1);
  });

  it("constructed: file in neither CI nor TOOLCHAIN nor deploy-machine is red", () => {
    const scripts: Record<string, string> = {
      "test:verify":
        "node --import tsx --test test/commercial-active-manifest-policy.test.ts",
    };
    for (const gate of CI_GATE_SCRIPTS) {
      if (gate === "test") {
        scripts[gate] = "node --import tsx scripts/run-hardhat-test.ts";
      } else if (gate === "test:ci") {
        scripts[gate] = "node --import tsx scripts/run-test-ci.ts";
      } else {
        scripts[gate] = "node --import tsx --test";
      }
    }
    for (const gate of Object.keys(TOOLCHAIN_GATES)) {
      scripts[gate] = "node --import tsx --test";
    }
    const holes = findCiReachabilityHoles({
      allTestFiles: [
        "test/commercial-active-manifest-policy.test.ts",
        "test/orphan-unreachable.test.ts",
      ],
      scripts,
    });
    assert.ok(
      holes.some(
        (h) =>
          h.file === "test/orphan-unreachable.test.ts" &&
          h.reason === "unreachable",
      ),
      `expected orphan unreachable; got ${JSON.stringify(holes)}`,
    );
    assert.equal(
      holes.some(
        (h) => h.file === "test/commercial-active-manifest-policy.test.ts",
      ),
      false,
      "deploy-machine member must not be a hole",
    );
  });

  it("every full-set gate belongs to at least one area; union equals full set; app has no TOOLCHAIN", () => {
    assert.deepEqual(
      findAreaMembershipHoles(),
      [],
      `area membership holes: ${JSON.stringify(findAreaMembershipHoles())}`,
    );
    const full = fullGateSet();
    const covered = new Set<string>();
    for (const area of AREA_KEYS) {
      for (const gate of AREA_GATE_MAP[area].gates) covered.add(gate);
    }
    assert.deepEqual([...covered].sort(), [...full].sort());
    for (const gate of AREA_GATE_MAP.app.gates) {
      assert.equal(
        gate in TOOLCHAIN_GATES,
        false,
        `app must not include TOOLCHAIN gate ${gate}`,
      );
    }
    assert.equal("test:verify" in PKG.scripts, true);
    assert.equal(full.has("test:verify" as never), false);
  });

  it("constructed: orphan gate outside all areas is red", () => {
    const planted: Record<AreaKey, AreaGateEntry> = {
      app: { gates: AREA_GATE_MAP.app.gates },
      contracts: { gates: AREA_GATE_MAP.contracts.gates },
      svm: { gates: AREA_GATE_MAP.svm.gates },
      indexer: {
        gates: AREA_GATE_MAP.indexer.gates.filter((g) => g !== "test:ponder"),
      },
    };
    const holes = findAreaMembershipHoles(planted);
    assert.ok(
      holes.some((h) => h.kind === "orphan_gate" && h.gate === "test:ponder"),
      `expected orphan test:ponder; got ${JSON.stringify(holes)}`,
    );
  });

  it("constructed: app carrying a TOOLCHAIN gate is red", () => {
    const planted: Record<AreaKey, AreaGateEntry> = {
      app: { gates: [...AREA_GATE_MAP.app.gates, "test:e2e"] },
      contracts: { gates: AREA_GATE_MAP.contracts.gates },
      svm: { gates: AREA_GATE_MAP.svm.gates },
      indexer: { gates: AREA_GATE_MAP.indexer.gates },
    };
    const holes = findAreaMembershipHoles(planted);
    assert.ok(
      holes.some((h) => h.kind === "app_toolchain" && h.gate === "test:e2e"),
      `expected app_toolchain test:e2e; got ${JSON.stringify(holes)}`,
    );
  });

  it("areaGatesInCiOrder closes under GATE_PREREQUISITES (compile before test:ci)", () => {
    for (const area of ["app", "svm", "indexer"] as const) {
      const gates = areaGatesInCiOrder(area);
      assert.ok(
        gates.includes("compile"),
        `${area} resolved list must include compile`,
      );
      assert.ok(
        gates.includes("test:ci"),
        `${area} resolved list must include test:ci`,
      );
      assert.ok(
        gates.indexOf("compile") < gates.indexOf("test:ci"),
        `${area}: compile must precede test:ci`,
      );
    }
    assert.deepEqual(GATE_PREREQUISITES["test:ci"], ["compile"]);
    assert.deepEqual(GATE_PREREQUISITES.test, ["compile"]);
    assert.deepEqual(GATE_PREREQUISITES["test:e2e"], ["compile"]);
  });

  it("constructed: empty closure prereqs leave areas missing compile", () => {
    const holes = findAreaMembershipHoles(
      AREA_GATE_MAP,
      GATE_PREREQUISITES,
      {},
    );
    assert.ok(
      holes.some(
        (h) =>
          h.kind === "area_missing_prerequisite" &&
          h.prerequisite === "compile" &&
          h.gate === "test:ci",
      ),
      `expected area_missing_prerequisite compile; got ${JSON.stringify(holes)}`,
    );
  });

  it("constructed: prerequisite after dependent in canonical order is red", () => {
    const planted = {
      ...GATE_PREREQUISITES,
      compile: ["test:ci"] as const,
    };
    const holes = findAreaMembershipHoles(AREA_GATE_MAP, planted);
    assert.ok(
      holes.some(
        (h) =>
          h.kind === "prerequisite_order" &&
          h.gate === "compile" &&
          h.prerequisite === "test:ci",
      ),
      `expected prerequisite_order; got ${JSON.stringify(holes)}`,
    );
  });

  it("ci.yml gate step order matches ciGatesInCiOrder", () => {
    const yaml = fs.readFileSync(
      path.join(ROOT, ".github/workflows/ci.yml"),
      "utf8",
    );
    assert.equal(
      ciYamlGateOrderMismatch(yaml),
      null,
      `ci.yml order mismatch: ${JSON.stringify(ciYamlGateOrderMismatch(yaml))}`,
    );
    assert.ok(ciGatesInCiOrder().includes("compile"));
  });

  it("constructed: swapped ci.yml gate steps are red", () => {
    const live = fs.readFileSync(
      path.join(ROOT, ".github/workflows/ci.yml"),
      "utf8",
    );
    assert.equal(ciYamlGateOrderMismatch(live), null);
    const swapped = live
      .replace(
        /^\s*- name: Typecheck\n\s*run: pnpm typecheck\n/m,
        "      - name: Lint\n        run: pnpm lint\n",
      )
      .replace(
        /^\s*- name: Lint\n\s*run: pnpm lint\n/m,
        "      - name: Typecheck\n        run: pnpm typecheck\n",
      );
    // If the naive double-replace collapsed, force an explicit swap in the run lines.
    const forced = live.replace(
      /(run:\s*pnpm\s+)typecheck(\s*\n[\s\S]*?run:\s*pnpm\s+)lint/,
      "$1lint$2typecheck",
    );
    const mismatch = ciYamlGateOrderMismatch(forced);
    assert.ok(
      mismatch != null,
      "planted swap of typecheck/lint must fail ciYamlGateOrderMismatch",
    );
    assert.notDeepEqual(mismatch!.actual, mismatch!.expected);
    void swapped;
  });

  it("package.json gates:* scripts invoke the derived runner", () => {
    for (const area of AREA_KEYS) {
      assert.equal(
        PKG.scripts[`gates:${area}`],
        `node --import tsx scripts/run-gates-area.ts ${area}`,
      );
    }
  });
});

