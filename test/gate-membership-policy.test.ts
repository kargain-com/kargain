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
  CI_JOBS,
  DEPLOY_MACHINE_VERIFY_SUITES,
  GATE_PREREQUISITES,
  HARNESS_INNER_SUITE_SCRIPT,
  TOOLCHAIN_JOB_GATES,
  TOOLCHAIN_PROCESS_ENTRY_ROOTS,
  areaGatesInCiOrder,
  areasWithoutToolchainJob,
  ciGatesInCiOrder,
  ciYamlGateOrderMismatch,
  computePrGatePlan,
  decideGatesAggregator,
  filesForCiGateScript,
  findAreaMembershipHoles,
  findCiJobOverlapHoles,
  findCiReachabilityHoles,
  findDocsAreaRefsInSource,
  findMissingGateToolchains,
  findToolchainDocsRefHoles,
  fullGateSet,
  fullGateSetInCiOrder,
  computeAffectedAreas,
  findAreaPathClosureHoles,
  type AreaGateEntry,
  type AreaKey,
  type CiJobId,
  type FullGateScript,
} from "../lib/architecture/ci-verify-partition.ts";
import { listTestSuiteFiles } from "../lib/architecture/hardhat-test-suites.ts";
import { dirtyWorkingTreePaths } from "../scripts/lib/run-gates.ts";
import { buildStaticImportGraph } from "./policy-scan-helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = path.join(ROOT, "test");
const PKG = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
) as { scripts: Record<string, string> };

const TOOLCHAIN_CLOSURE_GRAPH_ROOTS = [
  "src",
  "lib",
  "scripts",
  "svm-ingest",
  "test",
  "svm",
] as const;

/** Live static-import + process-root closure for a path-filtered toolchain area. */
function toolchainAreaPathClosure(
  area: "contracts" | "svm" | "indexer",
  jobId: CiJobId,
): string[] {
  const graph = buildStaticImportGraph(TOOLCHAIN_CLOSURE_GRAPH_ROOTS, ROOT);

  function listFilesUnder(relDir: string): string[] {
    const abs = path.join(ROOT, relDir);
    if (!fs.existsSync(abs)) return [];
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === "node_modules" || ent.name === "target") continue;
          walk(full);
        } else {
          out.push(path.relative(ROOT, full).replace(/\\/g, "/"));
        }
      }
    };
    walk(abs);
    return out;
  }

  function resolveLocalSpec(fromRel: string, spec: string): string | null {
    let base = spec.startsWith("@/")
      ? spec.slice(2)
      : path
          .normalize(path.join(path.dirname(fromRel), spec))
          .replace(/\\/g, "/");
    base = base.replace(/\.(js|mjs|cjs)$/, "");
    for (const cand of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
    ]) {
      if (fs.existsSync(path.join(ROOT, cand))) return cand;
    }
    return null;
  }

  function bfsFrom(seeds: Iterable<string>): string[] {
    const visited = new Set<string>();
    const queue = [...seeds];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      if (!fs.existsSync(path.join(ROOT, current))) continue;
      visited.add(current);
      const node = graph.get(current);
      if (node) {
        for (const dep of node.localDeps) {
          if (!visited.has(dep)) queue.push(dep);
        }
        continue;
      }
      if (!/\.(?:ts|tsx)$/.test(current)) continue;
      const source = fs.readFileSync(path.join(ROOT, current), "utf8");
      const importRe =
        /(?:import|export)\s+(?:type\s+)?(?:[^"'();]+?\s+from\s+)?["']([^"']+)["']/g;
      let m: RegExpExecArray | null;
      while ((m = importRe.exec(source)) !== null) {
        const spec = m[1]!;
        if (!spec.startsWith(".") && !spec.startsWith("@/")) continue;
        const resolved = resolveLocalSpec(current, spec);
        if (resolved && !visited.has(resolved)) queue.push(resolved);
      }
    }
    return [...visited].sort();
  }

  const job = CI_JOBS.find((j) => j.id === jobId)!;
  const seeds = new Set<string>();
  for (const gate of job.gates) {
    if (gate === "test:svm") continue;
    for (const f of filesForCiGateScript(gate, PKG.scripts)) seeds.add(f);
  }
  const process = TOOLCHAIN_PROCESS_ENTRY_ROOTS[area];
  for (const e of process.tsEntries) seeds.add(e);
  for (const root of process.dirRoots) {
    for (const f of listFilesUnder(root.replace(/\/$/, ""))) seeds.add(f);
  }
  return bfsFrom(seeds);
}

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
    assert.ok(TOOLCHAIN_JOB_GATES.includes("test:svm-ingest"));
    assert.ok(TOOLCHAIN_JOB_GATES.includes("test:e2e"));
    assert.equal(DEPLOY_MACHINE_VERIFY_SUITES.length, 1);
    assert.deepEqual(findCiJobOverlapHoles(), []);
  });

  it("constructed: file in neither CI job nor deploy-machine is red", () => {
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
    for (const gate of TOOLCHAIN_JOB_GATES) {
      scripts[gate] = "node --import tsx --test";
      scripts[`${gate}:suite`] = "node --import tsx --test";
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

  it("every full-set gate belongs to at least one area; union equals full set; app and docs have no toolchain-job gate", () => {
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
    const toolchain = new Set<string>(TOOLCHAIN_JOB_GATES);
    const noToolchain = areasWithoutToolchainJob();
    assert.ok(noToolchain.has("app"));
    assert.ok(noToolchain.has("docs"));
    for (const area of noToolchain) {
      for (const gate of AREA_GATE_MAP[area].gates) {
        assert.equal(
          toolchain.has(gate),
          false,
          `${area} must not include toolchain-job gate ${gate}`,
        );
      }
    }
    assert.deepEqual(areaGatesInCiOrder("docs"), ["compile", "test:ci"]);
    assert.equal("test:verify" in PKG.scripts, true);
    assert.equal(full.has("test:verify" as never), false);
  });

  it("constructed: orphan gate outside all areas is red", () => {
    const planted: Record<AreaKey, AreaGateEntry> = {
      ...AREA_GATE_MAP,
      indexer: {
        gates: AREA_GATE_MAP.indexer.gates.filter((g) => g !== "test:ponder"),
        paths: AREA_GATE_MAP.indexer.paths,
      },
    };
    const holes = findAreaMembershipHoles(planted);
    assert.ok(
      holes.some((h) => h.kind === "orphan_gate" && h.gate === "test:ponder"),
      `expected orphan test:ponder; got ${JSON.stringify(holes)}`,
    );
  });

  it("constructed: app or docs carrying a toolchain-job gate is red", () => {
    const plantedApp: Record<AreaKey, AreaGateEntry> = {
      ...AREA_GATE_MAP,
      app: {
        gates: [...AREA_GATE_MAP.app.gates, "test:e2e"],
        paths: AREA_GATE_MAP.app.paths,
      },
    };
    const appHoles = findAreaMembershipHoles(plantedApp);
    assert.ok(
      appHoles.some(
        (h) =>
          h.kind === "area_toolchain" &&
          h.area === "app" &&
          h.gate === "test:e2e",
      ),
      `expected area_toolchain app/test:e2e; got ${JSON.stringify(appHoles)}`,
    );

    const plantedDocs: Record<AreaKey, AreaGateEntry> = {
      ...AREA_GATE_MAP,
      docs: {
        gates: [...AREA_GATE_MAP.docs.gates, "test:svm"],
        paths: AREA_GATE_MAP.docs.paths,
      },
    };
    const docsHoles = findAreaMembershipHoles(plantedDocs);
    assert.ok(
      docsHoles.some(
        (h) =>
          h.kind === "area_toolchain" &&
          h.area === "docs" &&
          h.gate === "test:svm",
      ),
      `expected area_toolchain for docs carrying test:svm; got ${JSON.stringify(docsHoles)}`,
    );
  });

  it("constructed: gate in two CI jobs is red", () => {
    const planted = CI_JOBS.map((j) =>
      j.id === "e2e" ? { ...j, gates: ["test:e2e", "test:svm"] as const } : j,
    );
    const holes = findCiJobOverlapHoles(planted);
    assert.ok(
      holes.some((h) => h.gate === "test:svm" && h.jobs.includes("e2e")),
      `expected overlap on test:svm; got ${JSON.stringify(holes)}`,
    );
  });

  it("unmatched file forces all toolchain jobs; UI-only and docs-only do not", () => {
    const ui = computeAffectedAreas({
      changedFiles: ["components/ui/button.tsx"],
    });
    assert.equal(ui.runAllToolchain, false);
    assert.deepEqual(ui.toolchainJobs, []);

    const docsOnly = computeAffectedAreas({
      changedFiles: ["docs/adr/README.md", "AGENTS.md"],
    });
    assert.deepEqual(docsOnly.affected, ["docs"]);
    assert.equal(docsOnly.unmatched, false);
    assert.equal(docsOnly.runAllToolchain, false);
    assert.deepEqual(docsOnly.toolchainJobs, []);

    const docsPlusContracts = computeAffectedAreas({
      changedFiles: ["docs/adr/README.md", "contracts/KarPassport.sol"],
    });
    assert.ok(docsPlusContracts.affected.includes("docs"));
    assert.ok(docsPlusContracts.affected.includes("contracts"));
    assert.deepEqual(docsPlusContracts.toolchainJobs, ["e2e"]);

    const docsPlusUnmatched = computeAffectedAreas({
      changedFiles: ["docs/adr/README.md", "totally-unmapped/file.ts"],
    });
    assert.equal(docsPlusUnmatched.unmatched, true);
    assert.equal(docsPlusUnmatched.runAllToolchain, true);
    assert.deepEqual(docsPlusUnmatched.toolchainJobs, [
      "e2e",
      "svm",
      "svm-ingest",
    ]);

    const unmatched = computeAffectedAreas({
      changedFiles: ["totally-unmapped/file.ts"],
    });
    assert.equal(unmatched.unmatched, true);
    assert.equal(unmatched.runAllToolchain, true);
    assert.ok(unmatched.toolchainJobs.includes("e2e"));
    assert.ok(unmatched.toolchainJobs.includes("svm"));
    assert.ok(unmatched.toolchainJobs.includes("svm-ingest"));

    const svmOnly = computeAffectedAreas({
      changedFiles: ["svm/Cargo.toml"],
    });
    assert.deepEqual(svmOnly.toolchainJobs, ["svm"]);

    const ingestOnly = computeAffectedAreas({
      changedFiles: ["svm-ingest/main.ts"],
    });
    assert.ok(ingestOnly.toolchainJobs.includes("svm-ingest"));
  });

  it("aggregator: skip while affected / failed job / cancelled is red; unaffected skip is green", () => {
    const base = {
      affectedAreas: "success" as const,
      alwaysOn: "success" as const,
      toolchain: {
        e2e: "success" as const,
        svm: "success" as const,
        "svm-ingest": "success" as const,
      },
      affectedToolchainJobs: ["e2e", "svm", "svm-ingest"] as const,
    };
    assert.equal(decideGatesAggregator(base).ok, true);

    assert.equal(
      decideGatesAggregator({
        ...base,
        toolchain: { ...base.toolchain, svm: "skipped" },
      }).ok,
      false,
    );
    assert.match(
      decideGatesAggregator({
        ...base,
        toolchain: { ...base.toolchain, svm: "skipped" },
      }).reason,
      /skipped while affected/,
    );

    assert.equal(
      decideGatesAggregator({
        ...base,
        toolchain: { ...base.toolchain, e2e: "failure" },
      }).ok,
      false,
    );
    assert.equal(
      decideGatesAggregator({
        ...base,
        toolchain: { ...base.toolchain, e2e: "cancelled" },
      }).ok,
      false,
    );
    assert.equal(
      decideGatesAggregator({
        ...base,
        affectedAreas: "failure",
      }).ok,
      false,
    );

    assert.equal(
      decideGatesAggregator({
        ...base,
        toolchain: { ...base.toolchain, svm: "skipped" },
        affectedToolchainJobs: ["e2e", "svm-ingest"],
      }).ok,
      true,
    );

    assert.equal(
      decideGatesAggregator({
        ...base,
        affectedAreas: "skipped",
      }).ok,
      false,
      "skipped affected-areas must be red",
    );
    assert.match(
      decideGatesAggregator({
        ...base,
        affectedAreas: "skipped",
      }).reason,
      /affected-areas skipped/,
    );
  });

  it("areaGatesInCiOrder closes under GATE_PREREQUISITES (compile before test:ci)", () => {
    for (const area of ["app", "svm", "indexer", "docs"] as const) {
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
  });

  it("package.json gates:* scripts invoke the derived runner", () => {
    for (const area of AREA_KEYS) {
      assert.equal(
        PKG.scripts[`gates:${area}`],
        `node --import tsx scripts/run-gates-area.ts ${area}`,
      );
    }
    assert.equal(
      PKG.scripts["gates:pr"],
      "node --import tsx scripts/run-gates-pr.ts",
    );
  });

  it("constructed: area path closure hole is red", () => {
    const planted: Record<AreaKey, AreaGateEntry> = {
      ...AREA_GATE_MAP,
      contracts: {
        ...AREA_GATE_MAP.contracts,
        // Drop src/** so e2e process roots only match indexer.
        paths: AREA_GATE_MAP.contracts.paths.filter((p) => p !== "src/**"),
      },
    };
    const holes = findAreaPathClosureHoles({
      area: "contracts",
      closureFiles: ["src/index.ts"],
      map: planted,
    });
    assert.ok(
      holes.some(
        (h) =>
          h.area === "contracts" &&
          h.file === "src/index.ts" &&
          h.reason === "matches_other_area_only",
      ),
      `expected closure hole; got ${JSON.stringify(holes)}`,
    );
  });

  it("lib/web3/commercial-active.ts alone runs every toolchain job", () => {
    const r = computeAffectedAreas({
      changedFiles: ["lib/web3/commercial-active.ts"],
    });
    assert.ok(r.toolchainJobs.includes("e2e"));
    assert.ok(r.toolchainJobs.includes("svm"));
    assert.ok(r.toolchainJobs.includes("svm-ingest"));
  });

  it("live toolchain path closures have zero other-area-only holes", () => {
    for (const [area, jobId] of [
      ["contracts", "e2e"],
      ["svm", "svm"],
      ["indexer", "svm-ingest"],
    ] as const) {
      const closure = toolchainAreaPathClosure(area, jobId);
      const holes = findAreaPathClosureHoles({
        area,
        closureFiles: closure,
      });
      assert.deepEqual(
        holes,
        [],
        `${area}/${jobId} path closure holes (${holes.length}): ${JSON.stringify(holes.slice(0, 25))}`,
      );
    }
  });

  it("constructed: removing a live needed glob from the map is red", () => {
    const planted: Record<AreaKey, AreaGateEntry> = {
      ...AREA_GATE_MAP,
      indexer: {
        ...AREA_GATE_MAP.indexer,
        paths: AREA_GATE_MAP.indexer.paths.filter((p) => p !== "lib/web3/**"),
      },
    };
    const closure = toolchainAreaPathClosure("indexer", "svm-ingest");
    const holes = findAreaPathClosureHoles({
      area: "indexer",
      closureFiles: closure,
      map: planted,
    });
    assert.ok(
      holes.length > 0 &&
        holes.every((h) => h.reason === "matches_other_area_only"),
      `expected live-closure holes against planted map; got ${JSON.stringify(holes.slice(0, 10))}`,
    );
    assert.ok(
      holes.some((h) => h.file.startsWith("lib/web3/")),
      `expected a lib/web3/* hole; got ${JSON.stringify(holes.slice(0, 10))}`,
    );
  });

  it("harness inner suite scripts are declared once; missing inner throws", () => {
    for (const [gate, inner] of Object.entries(HARNESS_INNER_SUITE_SCRIPT)) {
      assert.ok(PKG.scripts[inner!], `${gate} → ${inner} must exist`);
      assert.ok(
        filesForCiGateScript(gate, PKG.scripts).length > 0 ||
          gate === "test:svm",
      );
    }
    const withoutInner = { ...PKG.scripts };
    delete withoutInner["test:e2e:suite"];
    assert.throws(
      () => filesForCiGateScript("test:e2e", withoutInner),
      /missing inner suite/,
    );
  });

  it("gates:pr plan equals CI job gates for docs-only, docs+contracts, docs+unmatched", () => {
    const cases: Array<{
      label: string;
      files: string[];
      expectToolchain: CiJobId[];
    }> = [
      {
        label: "docs-only",
        files: ["docs/adr/README.md", "CONTRIBUTING.md"],
        expectToolchain: [],
      },
      {
        label: "docs+contracts",
        files: ["docs/adr/README.md", "contracts/KarPassport.sol"],
        expectToolchain: ["e2e"],
      },
      {
        label: "docs+unmatched",
        files: ["docs/adr/README.md", "totally-unmapped/file.ts"],
        expectToolchain: ["e2e", "svm", "svm-ingest"],
      },
    ];

    for (const c of cases) {
      const plan = computePrGatePlan({ changedFiles: c.files });
      assert.deepEqual(
        plan.toolchainJobs,
        c.expectToolchain,
        `${c.label}: toolchain jobs`,
      );

      const runIds = new Set<CiJobId>(["always-on", ...plan.toolchainJobs]);
      const wanted = new Set<FullGateScript>();
      for (const job of CI_JOBS) {
        if (!runIds.has(job.id)) continue;
        for (const g of job.gates) wanted.add(g);
      }
      const fromJobs = fullGateSetInCiOrder().filter((g) => wanted.has(g));
      assert.deepEqual(
        plan.gates,
        fromJobs,
        `${c.label}: plan must equal CI job gate union`,
      );
      assert.deepEqual(
        plan.gates.slice(0, ciGatesInCiOrder().length),
        [...ciGatesInCiOrder()],
        `${c.label}: always-on prefix`,
      );
      for (const jobId of c.expectToolchain) {
        const job = CI_JOBS.find((j) => j.id === jobId)!;
        for (const g of job.gates) {
          assert.ok(
            plan.gates.includes(g),
            `${c.label}: plan must include ${jobId} gate ${g}`,
          );
        }
      }
    }
  });

  it("constructed: missing host toolchain fails by gate name", () => {
    const plan = computePrGatePlan({
      changedFiles: ["contracts/KarPassport.sol"],
    });
    assert.ok(plan.gates.includes("test:e2e"));
    const missing = findMissingGateToolchains(plan.gates, () => false);
    assert.ok(
      missing.some((m) => m.gate === "test:e2e" && m.command === "docker"),
      `expected test:e2e/docker missing; got ${JSON.stringify(missing)}`,
    );
    const svmPlan = computePrGatePlan({
      changedFiles: ["svm/Cargo.toml"],
    });
    assert.ok(svmPlan.gates.includes("test:svm-stand"));
    const missingStand = findMissingGateToolchains(
      svmPlan.gates,
      (cmd) => cmd !== "solana-keygen",
    );
    assert.ok(
      missingStand.some(
        (m) => m.gate === "test:svm-stand" && m.command === "solana-keygen",
      ),
      `expected test:svm-stand/solana-keygen missing; got ${JSON.stringify(missingStand)}`,
    );
    const present = findMissingGateToolchains(plan.gates, () => true);
    assert.deepEqual(present, []);
  });

  it("gates:pr dirty working tree plants are red; clean is green", () => {
    assert.deepEqual(dirtyWorkingTreePaths({ porcelainStdout: "" }), []);
    assert.deepEqual(
      dirtyWorkingTreePaths({
        porcelainStdout: " M lib/architecture/ci-verify-partition.ts\n",
      }),
      ["lib/architecture/ci-verify-partition.ts"],
    );
    assert.deepEqual(
      dirtyWorkingTreePaths({
        porcelainStdout: "?? scripts/run-gates-pr.ts\n",
      }),
      ["scripts/run-gates-pr.ts"],
    );
    assert.deepEqual(
      dirtyWorkingTreePaths({
        porcelainStdout:
          " M package.json\n?? new-file.ts\nR  old.ts -> new.ts\n",
      }).sort(),
      ["new-file.ts", "new.ts", "old.ts", "package.json"].sort(),
    );
  });

  it("docs-area ref table: join/resolve/shell/apostrophe red; svm README and URL green", () => {
    const cases: Array<{ file: string; source: string; expectRed: boolean; needle?: string }> = [
      {
        file: "test/e2e-local.test.ts",
        source: `import path from "node:path";\nconst p = path.join(ROOT, "docs", "contracts", "SPEC.md");\n`,
        expectRed: true,
        needle: "docs/contracts/SPEC.md",
      },
      {
        file: "test/e2e-local.test.ts",
        source: `import { resolve } from "node:path";\nimport { readdirSync } from "node:fs";\nreaddirSync(resolve(ROOT, "docs"));\n`,
        expectRed: true,
        needle: "docs",
      },
      {
        file: "test/e2e-local.test.ts",
        source: `it("doesn't drift", () => readFileSync("docs/contracts/SPEC.md"));\n`,
        expectRed: true,
        needle: "docs/contracts/SPEC.md",
      },
      {
        file: "scripts/e2e-local.sh",
        source: ["#!/usr/bin/env bash", "cat docs/contracts/SPEC.md", ""].join(
          "\n",
        ),
        expectRed: true,
        needle: "docs/contracts/SPEC.md",
      },
      {
        file: "test/e2e-local.test.ts",
        source: `const p = "svm/README.md";\n`,
        expectRed: false,
      },
      {
        file: "test/e2e-local.test.ts",
        source: `const u = "https://example.com/docs/intro";\n`,
        expectRed: false,
      },
    ];
    for (const c of cases) {
      const hits = findDocsAreaRefsInSource(c.file, c.source);
      if (c.expectRed) {
        assert.ok(
          hits.length > 0 &&
            (c.needle == null || hits.some((h) => h.includes(c.needle!))),
          `expected red for ${c.needle ?? c.source.slice(0, 40)}; got ${JSON.stringify(hits)}`,
        );
      } else {
        assert.deepEqual(
          hits,
          [],
          `expected green for ${c.source.trim()}; got ${JSON.stringify(hits)}`,
        );
      }
    }
  });

  it("live toolchain inputs do not refer to docs-area paths; planted refs are red then green", () => {
    function listFilesUnder(relDir: string): string[] {
      const abs = path.join(ROOT, relDir);
      if (!fs.existsSync(abs)) return [];
      const out: string[] = [];
      const walk = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (
              ent.name === "node_modules" ||
              ent.name === "target" ||
              ent.name === ".git"
            ) {
              continue;
            }
            walk(full);
          } else {
            out.push(path.relative(ROOT, full).replace(/\\/g, "/"));
          }
        }
      };
      walk(abs);
      return out;
    }

    const fileSet = new Set<string>();
    for (const job of CI_JOBS) {
      if (job.area == null) continue;
      const area = job.area;
      if (!(area in TOOLCHAIN_PROCESS_ENTRY_ROOTS)) continue;
      const processArea = area as keyof typeof TOOLCHAIN_PROCESS_ENTRY_ROOTS;
      for (const gate of job.gates) {
        if (gate === "test:svm") continue;
        for (const f of filesForCiGateScript(gate, PKG.scripts)) fileSet.add(f);
      }
      const process = TOOLCHAIN_PROCESS_ENTRY_ROOTS[processArea];
      for (const e of process.tsEntries) fileSet.add(e);
      for (const root of process.dirRoots) {
        for (const f of listFilesUnder(root.replace(/\/$/, ""))) fileSet.add(f);
      }
    }
    for (const f of listFilesUnder("svm")) {
      if (/\.(?:rs|toml)$/.test(f)) fileSet.add(f);
    }
    for (const [area, jobId] of [
      ["contracts", "e2e"],
      ["svm", "svm"],
      ["indexer", "svm-ingest"],
    ] as const) {
      for (const f of toolchainAreaPathClosure(area, jobId)) fileSet.add(f);
    }

    const liveFiles = new Map<string, string>();
    for (const rel of [...fileSet].sort()) {
      if (!/\.(?:ts|tsx|js|mjs|cjs|rs|sh|json|toml)$/.test(rel)) continue;
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) continue;
      liveFiles.set(rel, fs.readFileSync(abs, "utf8"));
    }

    assert.deepEqual(
      findToolchainDocsRefHoles({ files: liveFiles }),
      [],
      "live toolchain inputs must not refer to docs-area paths",
    );

    const e2eKey = "test/e2e-local.test.ts";
    assert.ok(
      liveFiles.has(e2eKey),
      "e2e suite must be in collected live toolchain file set",
    );
    const e2ePlant = new Map(liveFiles);
    e2ePlant.set(
      e2eKey,
      `${liveFiles.get(e2eKey)}\nconst planted = "docs/adr/README.md";\n`,
    );
    const e2eRed = findToolchainDocsRefHoles({ files: e2ePlant });
    assert.ok(
      e2eRed.some(
        (h) => h.file === e2eKey && h.detail.includes("docs/adr/README.md"),
      ),
      `expected e2e docs plant red; got ${JSON.stringify(e2eRed)}`,
    );
    assert.deepEqual(
      findDocsAreaRefsInSource(e2eKey, liveFiles.get(e2eKey)!),
      [],
      "unplanted e2e source must be green",
    );

    const rustKey = "svm/crates/kargain-price/src/lib.rs";
    assert.ok(
      liveFiles.has(rustKey),
      "Rust source must be in collected live toolchain file set",
    );
    const rustPlant = new Map(liveFiles);
    rustPlant.set(
      rustKey,
      `${liveFiles.get(rustKey)}\nfn plant() { let _ = include_str!("../../../../docs/contracts/SPEC.md"); }\n`,
    );
    const rustRed = findToolchainDocsRefHoles({ files: rustPlant });
    assert.ok(
      rustRed.some(
        (h) =>
          h.file === rustKey && h.detail.includes("docs/contracts/SPEC.md"),
      ),
      `expected include_str! docs plant red; got ${JSON.stringify(rustRed)}`,
    );
    assert.deepEqual(
      findDocsAreaRefsInSource(rustKey, liveFiles.get(rustKey)!),
      [],
      "live Rust source without docs include must stay green",
    );
  });
});

