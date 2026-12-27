/**
 * Sole owner: CI job membership, area path filters, reachability, aggregator.
 *
 * - `test:ci` = test:verify ∖ DEPLOY_MACHINE_VERIFY_SUITES (never a second file list).
 * - CI_JOBS = every GitHub Actions job (always-on + one per toolchain area), each
 *   with ordered gate scripts. YAML must match job by job.
 * - POSITIONED_GATES / CI_GATE_SCRIPTS = always-on job steps (compile/typecheck/
 *   lint / layer suites / build).
 * - AREA_GATE_MAP = contributor `gates:<area>` lists + PR path globs
 *   (incl. `docs` — documentation-only PRs skip toolchain jobs).
 * - `computePrGatePlan` = local `gates:pr` gate set (always-on ∪ affected
 *   toolchain jobs); must equal the gates CI would run for the same change set.
 * - Toolchain CI jobs exclude the docs area from checkout via patterns derived
 *   from `AREA_GATE_MAP.docs.paths` (no path list in ci.yml).
 * - Outside CI: DEPLOY_MACHINE_VERIFY_SUITES and opt-in live gates (test:vincent:live).
 *
 * Every suite under test/ (*.test.ts) must be reachable from a CI job gate
 * (incl. Hardhat via bare `test`) or the deploy-machine enumerator.
 * `test:verify` is not a full-gate-set member (CI already runs its runnable part as test:ci).
 */


import fs from "node:fs";
import path from "node:path";

import { HARDHAT_NATIVE_SUITES } from "./hardhat-test-suites";

export const VERIFY_SCRIPT_NAME = "test:verify" as const;

/**
 * Suites whose green (or vacuous-green) outcome depends on `deployments/` being
 * present on the machine. Today: live N7/SVM manifest match only.
 */
export const DEPLOY_MACHINE_VERIFY_SUITES = [
  "test/commercial-active-manifest-policy.test.ts",
] as const;

export type DeployMachineVerifySuite =
  (typeof DEPLOY_MACHINE_VERIFY_SUITES)[number];

/**
 * Always-on CI steps named in ci.yml; position is relative to CI_GATE_SCRIPTS.
 */
export const POSITIONED_GATES = {
  compile: "before",
  typecheck: "before",
  lint: "before",
  build: "after",
} as const;

export type PositionedGateScript = keyof typeof POSITIONED_GATES;

export type CiGatePosition = (typeof POSITIONED_GATES)[PositionedGateScript];

/**
 * Ordered always-on test steps after lint (before build). YAML must invoke each
 * via `pnpm <script>` — never a parallel hand-maintained file list.
 */
export const CI_GATE_SCRIPTS = [
  "test:ci",
  "test:unit",
  "test",
  "test:commerce-ui",
  "test:passport-ui",
  "test:bridge",
  "test:listing",
  "test:metadata",
  "test:messaging",
  "test:nostr",
  "test:notifications",
  "test:trust",
  "test:records",
  "test:geo",
  "test:vincent-commons",
  "test:verifier",
  "test:confirm-status",
  "test:vin-insight",
  "test:vin-assist",
  "test:vincent",
  "test:ponder",
] as const;

export type CiGateScript = (typeof CI_GATE_SCRIPTS)[number];

/** Gates that run in path-filtered toolchain jobs (not the always-on job). */
export const TOOLCHAIN_JOB_GATES = [
  "test:e2e",
  "test:svm",
  "test:svm-stand",
  "test:svm-ingest",
  "test:metadata-capture",
  "test:metadata-capture:replay",
] as const;

export type ToolchainJobGateScript = (typeof TOOLCHAIN_JOB_GATES)[number];

export type FullGateScript =
  | PositionedGateScript
  | CiGateScript
  | ToolchainJobGateScript;

export const CI_JOB_IDS = [
  "always-on",
  "e2e",
  "svm",
  "svm-ingest",
] as const;

export type CiJobId = (typeof CI_JOB_IDS)[number];

export type CiJobEntry = {
  /** GitHub Actions job id (must match ci.yml). */
  readonly id: CiJobId;
  /**
   * Area whose `paths` gate this job on pull_request.
   * null = always-on (never path-filtered).
   */
  readonly area: AreaKey | null;
  /** Ordered gate scripts this job runs via `pnpm <gate>`. */
  readonly gates: readonly FullGateScript[];
  /**
   * Affected-areas / job `if:` output flag for path-filtered jobs.
   * null = always-on (never path-filtered).
   */
  readonly runFlag: string | null;
};

/**
 * Every CI job. Reachability is derived from gate → suite scripts.
 * Policy checks ci.yml matches this list job by job; no gate in two jobs.
 */
export const CI_JOBS: readonly CiJobEntry[] = [
  {
    id: "always-on",
    area: null,
    runFlag: null,
    gates: [
      "compile",
      "typecheck",
      "lint",
      ...CI_GATE_SCRIPTS,
      "build",
    ],
  },
  {
    id: "e2e",
    area: "contracts",
    runFlag: "run_e2e",
    gates: ["test:e2e"],
  },
  {
    id: "svm",
    area: "svm",
    runFlag: "run_svm",
    gates: ["test:svm", "test:svm-stand"],
  },
  {
    id: "svm-ingest",
    area: "indexer",
    runFlag: "run_svm_ingest",
    gates: ["test:svm-ingest", "test:metadata-capture", "test:metadata-capture:replay"],
  },
];

/** Gates assigned to path-filtered toolchain jobs (derived). */
export function toolchainJobGateSet(
  jobs: readonly CiJobEntry[] = CI_JOBS,
): ReadonlySet<FullGateScript> {
  const out = new Set<FullGateScript>();
  for (const job of jobs) {
    if (job.area == null) continue;
    for (const g of job.gates) out.add(g);
  }
  return out;
}

/**
 * Gates that must run before a dependent (Hardhat `artifacts/` readers need
 * `compile`). Closure is applied by `areaGatesInCiOrder` — never hand-copy
 * prerequisites into each area list.
 */
export const GATE_PREREQUISITES: Partial<
  Record<FullGateScript, readonly FullGateScript[]>
> = {
  "test:ci": ["compile"],
  test: ["compile"],
  "test:e2e": ["compile"],
};

/** Canonical CI order: always-on order then toolchain job gates in CI_JOBS order. */
export function fullGateSetInCiOrder(
  jobs: readonly CiJobEntry[] = CI_JOBS,
): readonly FullGateScript[] {
  const out: FullGateScript[] = [];
  const seen = new Set<FullGateScript>();
  for (const job of jobs) {
    for (const g of job.gates) {
      if (seen.has(g)) continue;
      seen.add(g);
      out.push(g);
    }
  }
  return out;
}

export function fullGateSet(
  jobs: readonly CiJobEntry[] = CI_JOBS,
): ReadonlySet<FullGateScript> {
  return new Set(fullGateSetInCiOrder(jobs));
}

/** Always-on job gates in order (no toolchain jobs). */
export function ciGatesInCiOrder(
  jobs: readonly CiJobEntry[] = CI_JOBS,
): readonly FullGateScript[] {
  const always = jobs.find((j) => j.id === "always-on");
  if (!always) throw new Error("CI_JOBS missing always-on");
  return always.gates;
}

export function closeUnderPrerequisites(
  gates: readonly FullGateScript[],
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): Set<FullGateScript> {
  const out = new Set<FullGateScript>(gates);
  let changed = true;
  while (changed) {
    changed = false;
    for (const gate of [...out]) {
      for (const pre of prereqs[gate] ?? []) {
        if (!out.has(pre)) {
          out.add(pre);
          changed = true;
        }
      }
    }
  }
  return out;
}

export const AREA_KEYS = ["app", "contracts", "svm", "indexer", "docs"] as const;

export type AreaKey = (typeof AREA_KEYS)[number];

export type AreaGateEntry = {
  gates: readonly FullGateScript[];
  /** Path globs (minimatch-style prefixes / ** patterns) for PR affected-areas. */
  paths: readonly string[];
};

/**
 * Areas that must not carry a toolchain-job gate (`app`, `docs`).
 * Derived from CI_JOBS: every area that is never a path-filtered job's `area`.
 */
export function areasWithoutToolchainJob(
  jobs: readonly CiJobEntry[] = CI_JOBS,
  keys: readonly AreaKey[] = AREA_KEYS,
): ReadonlySet<AreaKey> {
  const withJob = new Set<AreaKey>();
  for (const job of jobs) {
    if (job.area != null) withJob.add(job.area);
  }
  return new Set(keys.filter((a) => !withJob.has(a)));
}

/**
 * CI-config paths: any change forces every toolchain job on pull_request.
 */
export const CI_CONFIG_PATHS = [
  ".github/workflows/**",
  "lib/architecture/ci-verify-partition.ts",
  "lib/architecture/agave-pin.ts",
  "lib/architecture/postgres-pin.ts",
  "scripts/ci-affected-areas.ts",
  "scripts/ci-gates-aggregate.ts",
  "scripts/ci-exclude-docs-area.ts",
  "package.json",
  "pnpm-lock.yaml",
  ".node-version",
] as const;

/**
 * Harness gate → package.json inner suite script name (sole owner).
 * `filesForCiGateScript` reads this; a missing scripts[inner] entry throws.
 */
export const HARNESS_INNER_SUITE_SCRIPT: Readonly<
  Partial<Record<ToolchainJobGateScript, string>>
> = {
  "test:e2e": "test:e2e:suite",
  "test:svm-ingest": "test:svm-ingest:suite",
  "test:svm-stand": "test:svm-stand:suite",
  "test:metadata-capture": "test:metadata-capture:suite",
  "test:metadata-capture:replay": "test:metadata-capture:replay:suite",
};

/**
 * Declared process entry TS files + directory roots for toolchain completeness.
 * Live policy walks static import closure of entries and every file under roots.
 * Completeness: closure files must match the area's paths or no area.
 */
export type ToolchainProcessEntries = {
  /** Repo-relative TS process entries the harness / gate executes. */
  readonly tsEntries: readonly string[];
  /** Repo-relative directory roots (every file under them is an input). */
  readonly dirRoots: readonly string[];
};

export const TOOLCHAIN_PROCESS_ENTRY_ROOTS: Readonly<
  Record<"contracts" | "svm" | "indexer", ToolchainProcessEntries>
> = {
  contracts: {
    tsEntries: [
      "ponder.config.ts",
      "ponder.schema.ts",
      "scripts/deploy-local.ts",
      "scripts/lib/print-local-env.ts",
    ],
    dirRoots: ["src/"],
  },
  svm: {
    tsEntries: [
      "scripts/svm-build-deploy-artifacts.ts",
      "scripts/lib/svm-deploy-artifact.ts",
    ],
    dirRoots: ["svm/stand/"],
  },
  indexer: {
    tsEntries: ["svm-ingest/main.ts", "metadata-capture/main.ts"],
    dirRoots: [],
  },
};

/**
 * Per-area gate lists for `pnpm gates:<area>` + PR path filters.
 * Areas without a toolchain job (`app`, `docs`) must contain no
 * toolchain-job gate. Prerequisites (e.g. `compile` for `test:ci`) are
 * added by `areaGatesInCiOrder` — do not hand-copy them into every area.
 */
export const AREA_GATE_MAP: Record<AreaKey, AreaGateEntry> = {
  app: {
    paths: [
      "app/**",
      "components/**",
      "hooks/**",
      "adapters/**",
      "lib/geo/**",
      "lib/messaging/**",
      "lib/nostr/**",
      "lib/notifications/**",
      "lib/passport/**",
      "lib/storage/**",
      "lib/trust/**",
      "lib/vin/**",
      "lib/vincent/**",
      "public/**",
    ],
    gates: [
      "typecheck",
      "lint",
      "build",
      "test:ci",
      "test:unit",
      "test:commerce-ui",
      "test:passport-ui",
      "test:bridge",
      "test:listing",
      "test:metadata",
      "test:messaging",
      "test:nostr",
      "test:notifications",
      "test:trust",
      "test:records",
      "test:geo",
      "test:vincent-commons",
      "test:verifier",
      "test:confirm-status",
      "test:vin-insight",
      "test:vin-assist",
      "test:vincent",
    ],
  },
  contracts: {
    paths: [
      "contracts/**",
      "hardhat.config.*",
      "scripts/deploy*.ts",
      "scripts/e2e-local.sh",
      "scripts/lib/print-local-env.ts",
      "scripts/lib/load-deployment.ts",
      "svm/crates/**/*.manifest.json",
      "test/e2e-local.test.ts",
      "test/bonded-challenge/**",
      "test/mandate-recall/**",
      "test/consignment-base/**",
      "test/fixed-price/**",
      "test/ascending/**",
      "ponder.config.ts",
      "ponder.schema.ts",
      "src/**",
      "svm-ingest/db/projection-schema.sql",
      "lib/web3/**",
      "lib/custody/**",
      "lib/svm/**",
      "lib/passport/**",
      "lib/kar-pro/**",
      "lib/storage/**",
      "lib/metadata-capture/**",
      "lib/geo/**",
      "lib/notifications/**",
      "lib/types/**",
      "lib/commerce/**",
      "lib/marketplace/**",
      "lib/challenge/**",
      "lib/contracts/**",
      "lib/architecture/**",
      "abis/**",
    ],
    gates: [
      "compile",
      "typecheck",
      "lint",
      "build",
      "test:ci",
      "test:unit",
      "test",
      "test:e2e",
    ],
  },
  svm: {
    paths: [
      "svm/**",
      "test/svm-stand.test.ts",
      "lib/architecture/agave-pin.ts",
      "lib/architecture/**",
      "lib/svm/**",
      "lib/custody/**",
      "lib/web3/**",
      "lib/passport/**",
      "lib/storage/**",
      "lib/types/**",
      "lib/commerce/**",
      "lib/challenge/**",
      "lib/marketplace/**",
      "lib/contracts/**",
      "scripts/svm-build-deploy-artifacts.ts",
      "scripts/lib/svm-deploy-artifact.ts",
      "scripts/lib/load-deployment.ts",
    ],
    gates: [
      "typecheck",
      "lint",
      "build",
      "test:ci",
      "test:unit",
      "test:svm",
      "test:svm-stand",
    ],
  },
  indexer: {
    paths: [
      "src/**",
      "ponder.config.ts",
      "ponder.schema.ts",
      "svm-ingest/**",
      "metadata-capture/**",
      "lib/metadata-capture/**",
      "svm/crates/**/*.manifest.json",
      "lib/svm/**",
      "lib/custody/**",
      "lib/web3/**",
      "lib/passport/**",
      "lib/kar-pro/**",
      "lib/geo/**",
      "lib/storage/**",
      "lib/types/**",
      "lib/architecture/**",
      "lib/commerce/**",
      "lib/challenge/**",
      "lib/marketplace/**",
      "lib/contracts/**",
      "Dockerfile.svm-ingest",
      "Dockerfile.ponder",
      "scripts/svm-ingest*.ts",
      "scripts/lib/svm-ingest*.ts",
      "scripts/metadata-capture-ready-probe.ts",
      "scripts/lib/metadata-capture-readiness-probe.ts",
      "scripts/lib/load-deployment.ts",
      "scripts/lib/svm-deploy-artifact.ts",
      "test/svm-*.test.ts",
      "test/solana-rpc-timeout-bounds.test.ts",
      "test/metadata-capture*.test.ts",
      "test/helpers/metadata-capture*.ts",
      "test/helpers/metadata-replay*.ts",
      "test/helpers/metadata-ans104-proof.ts",
      "test/fixtures/ar-gateway-metadata/**",
      "lib/architecture/postgres-pin.ts",
      "scripts/svm-ingest-local.sh",
      "scripts/metadata-capture-harness.sh",
      "scripts/metadata-capture-replay-harness.sh",
      "scripts/lib/metadata-replay-*.ts",
    ],
    gates: [
      "typecheck",
      "lint",
      "build",
      "test:ci",
      "test:unit",
      "test:ponder",
      "test:svm-ingest",
      "test:metadata-capture",
      "test:metadata-capture:replay",
    ],
  },
  docs: {
    paths: [
      "docs/**",
      "README.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "AGENTS.md",
      "LICENSE",
      ".github/ISSUE_TEMPLATE/**",
      ".github/PULL_REQUEST_TEMPLATE.md",
    ],
    // Like app: no toolchain-job gate. Prerequisites close under areaGatesInCiOrder.
    gates: ["test:ci"],
  },
};

/** Area gates closed under prerequisites, in canonical CI order. */
export function areaGatesInCiOrder(
  area: AreaKey,
  map: Record<AreaKey, AreaGateEntry> = AREA_GATE_MAP,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
  jobs: readonly CiJobEntry[] = CI_JOBS,
): FullGateScript[] {
  const wanted = closeUnderPrerequisites(map[area].gates, prereqs);
  return fullGateSetInCiOrder(jobs).filter((g) => wanted.has(g));
}

export type AreaMembershipHole =
  | { kind: "orphan_gate"; gate: FullGateScript }
  | { kind: "unknown_gate"; area: AreaKey; gate: string }
  | { kind: "area_toolchain"; area: AreaKey; gate: FullGateScript }
  | {
      kind: "prerequisite_order";
      gate: FullGateScript;
      prerequisite: FullGateScript;
    }
  | {
      kind: "area_missing_prerequisite";
      area: AreaKey;
      gate: FullGateScript;
      prerequisite: FullGateScript;
    };

/**
 * Every full-set gate ∈ ≥1 area; union = full set; areas without a toolchain
 * job ∩ toolchain-job gates = ∅; prerequisites precede dependents in canonical
 * order; every area's resolved list (via `closurePrereqs`) is closed under
 * `requiredPrereqs`.
 *
 * Plant: pass `closurePrereqs: {}` while `requiredPrereqs` stays live — areas
 * that declare `test:ci` then miss `compile`.
 */
export function findAreaMembershipHoles(
  map: Record<AreaKey, AreaGateEntry> = AREA_GATE_MAP,
  requiredPrereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
  closurePrereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = requiredPrereqs,
  jobs: readonly CiJobEntry[] = CI_JOBS,
): AreaMembershipHole[] {
  const full = fullGateSet(jobs);
  const holes: AreaMembershipHole[] = [];
  const covered = new Set<FullGateScript>();
  const toolchain = toolchainJobGateSet(jobs);
  const noToolchainAreas = areasWithoutToolchainJob(jobs);
  const order = fullGateSetInCiOrder(jobs);
  const index = new Map(order.map((g, i) => [g, i]));

  for (const [gate, deps] of Object.entries(requiredPrereqs) as Array<
    [FullGateScript, readonly FullGateScript[]]
  >) {
    const gi = index.get(gate);
    if (gi == null) continue;
    for (const pre of deps) {
      const pi = index.get(pre);
      if (pi == null || pi >= gi) {
        holes.push({ kind: "prerequisite_order", gate, prerequisite: pre });
      }
    }
  }

  for (const area of AREA_KEYS) {
    for (const gate of map[area].gates) {
      if (!full.has(gate as FullGateScript)) {
        holes.push({ kind: "unknown_gate", area, gate: String(gate) });
        continue;
      }
      covered.add(gate as FullGateScript);
      if (
        noToolchainAreas.has(area) &&
        toolchain.has(gate as FullGateScript)
      ) {
        holes.push({
          kind: "area_toolchain",
          area,
          gate: gate as FullGateScript,
        });
      }
    }
    const resolved = new Set(
      areaGatesInCiOrder(area, map, closurePrereqs, jobs),
    );
    for (const gate of map[area].gates) {
      for (const pre of requiredPrereqs[gate as FullGateScript] ?? []) {
        if (!resolved.has(pre)) {
          holes.push({
            kind: "area_missing_prerequisite",
            area,
            gate: gate as FullGateScript,
            prerequisite: pre,
          });
        }
      }
    }
  }
  for (const gate of full) {
    if (!covered.has(gate)) {
      holes.push({ kind: "orphan_gate", gate });
    }
  }
  return holes;
}

const TEST_FILE_RE = /test\/[^\s]+\.test\.ts/g;

export function parseTestFilesFromScriptBody(scriptBody: string): string[] {
  const matches = scriptBody.match(TEST_FILE_RE);
  return matches ?? [];
}

export function parseVerifyMembers(
  scripts: Record<string, string>,
): string[] {
  const body = scripts[VERIFY_SCRIPT_NAME];
  if (body == null) {
    throw new Error(`package.json scripts missing ${VERIFY_SCRIPT_NAME}`);
  }
  return parseTestFilesFromScriptBody(body);
}

export function isDeployMachineVerifySuite(rel: string): boolean {
  return (DEPLOY_MACHINE_VERIFY_SUITES as readonly string[]).includes(rel);
}

/** `test:verify` members that CI may run (verify ∖ deploy-machine enumerator). */
export function ciVerifyMembers(scripts: Record<string, string>): string[] {
  return parseVerifyMembers(scripts).filter(
    (f) => !isDeployMachineVerifySuite(f),
  );
}

export type VerifyPartitionHole = {
  file: string;
  reason: "in_neither" | "in_both";
};

/**
 * Bidirectional partition: every verify member is in CI xor enumerator;
 * intersection empty; union = verify.
 */
export function findVerifyPartitionHoles(
  scripts: Record<string, string>,
): VerifyPartitionHole[] {
  const verify = new Set(parseVerifyMembers(scripts));
  const ci = new Set(ciVerifyMembers(scripts));
  const machine = new Set<string>(DEPLOY_MACHINE_VERIFY_SUITES);
  const holes: VerifyPartitionHole[] = [];

  for (const file of verify) {
    const inCi = ci.has(file);
    const inMachine = machine.has(file);
    if (inCi === inMachine) {
      holes.push({
        file,
        reason: inCi ? "in_both" : "in_neither",
      });
    }
  }
  for (const file of machine) {
    if (!verify.has(file)) {
      holes.push({ file, reason: "in_neither" });
    }
  }
  return holes.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Vacuous green when `deployments/` is absent: early-return / skip without
 * asserting once the directory (or a deployments path) is missing. Such a suite
 * must not be CI-runnable — green-by-absence is worse than missing from CI.
 */
export function isVacuousGreenOnAbsentDeploymentsSource(
  source: string,
): boolean {
  if (!/deployments\b/.test(source)) return false;
  // Nested join(ROOT, "deployments") — scan to `;`, not bare `[^)]*`.
  if (
    /if\s*\(\s*!\s*(?:fs\.)?existsSync\s*\([^;]{0,200}?deployments[^;]{0,80}?\)\s*(?:\{\s*)?return\b/.test(
      source,
    )
  ) {
    return true;
  }
  // t.skip / test.skip after failed access/existsSync on deployments path.
  if (
    /(?:await\s+)?access\s*\([^;]{0,200}?deployments[^;]{0,80}?\)[\s\S]{0,200}?\bt\.skip\s*\(/.test(
      source,
    )
  ) {
    return true;
  }
  if (
    /if\s*\(\s*!\s*(?:fs\.)?existsSync\s*\([^;]{0,200}?deployments[^;]{0,80}?\)\s*\{[^}]{0,200}?\b(?:t|test)\.skip\s*\(/.test(
      source,
    )
  ) {
    return true;
  }
  return false;
}

export function ciRunnableVacuousDeploymentsViolation(args: {
  source: string;
  declaredCiRunnable: boolean;
}): string | null {
  if (!args.declaredCiRunnable) return null;
  if (!isVacuousGreenOnAbsentDeploymentsSource(args.source)) return null;
  return "CI-runnable suite passes vacuously when deployments/ is absent";
}

/** Files covered by a CI gate script (Hardhat `test` → HARDHAT_NATIVE_SUITES). */
export function filesForCiGateScript(
  scriptName: string,
  scripts: Record<string, string>,
): string[] {
  if (scriptName === "test") {
    return [...HARDHAT_NATIVE_SUITES];
  }
  if (scriptName === "test:ci") {
    return ciVerifyMembers(scripts);
  }
  if (scriptName === "test:svm") {
    return [];
  }
  const innerName =
    HARNESS_INNER_SUITE_SCRIPT[scriptName as ToolchainJobGateScript];
  if (innerName != null) {
    const inner = scripts[innerName];
    if (inner == null) {
      throw new Error(
        `package.json scripts missing inner suite ${innerName} for ${scriptName}`,
      );
    }
    return parseTestFilesFromScriptBody(inner);
  }
  const body = scripts[scriptName];
  if (body == null) {
    throw new Error(`package.json scripts missing ${scriptName}`);
  }
  return parseTestFilesFromScriptBody(body);
}

export function ciReachableTestFiles(
  scripts: Record<string, string>,
  jobs: readonly CiJobEntry[] = CI_JOBS,
): Set<string> {
  const out = new Set<string>();
  for (const job of jobs) {
    for (const gate of job.gates) {
      if (
        gate === "compile" ||
        gate === "typecheck" ||
        gate === "lint" ||
        gate === "build"
      ) {
        continue;
      }
      for (const f of filesForCiGateScript(gate, scripts)) out.add(f);
    }
  }
  return out;
}

export type CiReachabilityHole = {
  file: string;
  reason: "unreachable";
};

/**
 * Every suite file must be in some CI job ∪ deploy-machine.
 * Intentional Hardhat∩verify dual-home is fine (both are CI-reachable).
 */
export function findCiReachabilityHoles(args: {
  allTestFiles: readonly string[];
  scripts: Record<string, string>;
  jobs?: readonly CiJobEntry[];
}): CiReachabilityHole[] {
  const ci = ciReachableTestFiles(args.scripts, args.jobs ?? CI_JOBS);
  const machine = new Set<string>(DEPLOY_MACHINE_VERIFY_SUITES);
  const holes: CiReachabilityHole[] = [];
  for (const file of args.allTestFiles) {
    if (ci.has(file) || machine.has(file)) continue;
    holes.push({ file, reason: "unreachable" });
  }
  return holes.sort((a, b) => a.file.localeCompare(b.file));
}

function yamlHasPnpmGateStep(yaml: string, gate: string): boolean {
  // Bare `test` must not match `test:ci` / `test:unit` — require end of line.
  const re =
    gate === "test"
      ? /^\s*run:\s*pnpm\s+test\s*$/m
      : new RegExp(
          `^\\s*run:\\s*pnpm\\s+${gate.replace(":", "\\:")}\\s*$`,
          "m",
        );
  return re.test(yaml);
}

/**
 * ci.yml must invoke each always-on gate via a dedicated `run: pnpm <name>`.
 */
export function missingCiYamlGateSteps(yaml: string): string[] {
  const missing: string[] = [];
  for (const gate of ciGatesInCiOrder()) {
    if (!yamlHasPnpmGateStep(yaml, gate)) missing.push(gate);
  }
  return missing;
}

export type CiJobOverlapHole = {
  gate: FullGateScript;
  jobs: CiJobId[];
};

/** A gate assigned to two CI jobs is red. */
export function findCiJobOverlapHoles(
  jobs: readonly CiJobEntry[] = CI_JOBS,
): CiJobOverlapHole[] {
  const byGate = new Map<FullGateScript, CiJobId[]>();
  for (const job of jobs) {
    for (const gate of job.gates) {
      const list = byGate.get(gate) ?? [];
      list.push(job.id);
      byGate.set(gate, list);
    }
  }
  const holes: CiJobOverlapHole[] = [];
  for (const [gate, ids] of byGate) {
    if (ids.length > 1) holes.push({ gate, jobs: ids });
  }
  return holes.sort((a, b) => a.gate.localeCompare(b.gate));
}

const YAML_PNPM_GATE_RE = /^\s*run:\s*pnpm\s+(\S+)\s*$/gm;

/**
 * Slice a top-level job body from ci.yml (until the next top-level job).
 * Returns null when the job is absent — never falls back to the whole document.
 */
export function extractCiJobYaml(
  yaml: string,
  jobId: string,
): string | null {
  const re = new RegExp(`^ {2}${jobId.replace(/-/g, "\\-")}:\\s*$`, "m");
  const start = yaml.search(re);
  if (start < 0) return null;
  const rest = yaml.slice(start);
  const next = rest.search(/\n {2}[A-Za-z0-9_-]+:\s*$/m);
  if (next < 0) return rest;
  return rest.slice(0, next);
}

/** Ordered `run: pnpm <gate>` steps inside a job body. */
export function ciYamlJobGateStepOrder(jobBody: string): string[] {
  const out: string[] = [];
  for (const match of jobBody.matchAll(YAML_PNPM_GATE_RE)) {
    out.push(match[1]!);
  }
  return out;
}

/**
 * Expected ordered pnpm gate steps for a CI job: CI_JOBS gates plus declared
 * prerequisites that appear as explicit `run: pnpm` steps (e.g. e2e compile).
 */
export function expectedCiJobGateSteps(
  job: CiJobEntry,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): FullGateScript[] {
  if (job.area == null) return [...job.gates];
  // Prerequisites that are not themselves job.gates but must appear before them.
  const extras: FullGateScript[] = [];
  for (const g of job.gates) {
    for (const pre of prereqs[g] ?? []) {
      if (!job.gates.includes(pre) && !extras.includes(pre)) extras.push(pre);
    }
  }
  return [...extras, ...job.gates];
}

/** Full-gate-set members ∪ every declared prerequisite (for YAML step filtering). */
export function ciYamlComparableGateNames(
  jobs: readonly CiJobEntry[] = CI_JOBS,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): ReadonlySet<string> {
  const names = new Set<string>(fullGateSet(jobs));
  for (const preList of Object.values(prereqs)) {
    if (preList == null) continue;
    for (const pre of preList) names.add(pre);
  }
  return names;
}

export type CiYamlJobMismatch =
  | { kind: "missing_job"; jobId: string }
  | {
      kind: "gate_order";
      jobId: string;
      actual: string[];
      expected: FullGateScript[];
    }
  | { kind: "wrong_if"; jobId: string; expected: string }
  | { kind: "gates_missing_always" }
  | { kind: "gates_needs"; actual: string[]; expected: string[] };

/** Output flag name for a path-filtered toolchain job (from CI_JOBS.runFlag). */
export function toolchainJobRunFlag(
  jobId: CiJobId,
  jobs: readonly CiJobEntry[] = CI_JOBS,
): string | null {
  return jobs.find((j) => j.id === jobId)?.runFlag ?? null;
}

/**
 * Job-by-job ci.yml checks against CI_JOBS + aggregator `gates`.
 * An absent job is red (never a whole-document fallback).
 * Any full-set / prerequisite `run: pnpm` step outside the job's expected
 * list is a mismatch (a gate planted in a second job is red).
 */
export function findCiYamlJobMismatches(
  yaml: string,
  jobs: readonly CiJobEntry[] = CI_JOBS,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): CiYamlJobMismatch[] {
  const holes: CiYamlJobMismatch[] = [];
  const comparable = ciYamlComparableGateNames(jobs, prereqs);
  for (const job of jobs) {
    const body = extractCiJobYaml(yaml, job.id);
    if (body == null) {
      holes.push({ kind: "missing_job", jobId: job.id });
      continue;
    }
    const expected = expectedCiJobGateSteps(job, prereqs);
    const actual = ciYamlJobGateStepOrder(body).filter((name) =>
      comparable.has(name),
    );
    if (
      actual.length !== expected.length ||
      actual.some((g, i) => g !== expected[i])
    ) {
      holes.push({
        kind: "gate_order",
        jobId: job.id,
        actual,
        expected: [...expected],
      });
    }
    if (job.area != null) {
      const flag = job.runFlag;
      const expectedIf = `needs.affected-areas.outputs.${flag} == 'true'`;
      if (flag == null || !body.includes(`if: ${expectedIf}`)) {
        holes.push({
          kind: "wrong_if",
          jobId: job.id,
          expected: expectedIf,
        });
      }
    }
  }

  const gatesBody = extractCiJobYaml(yaml, "gates");
  if (gatesBody == null) {
    holes.push({ kind: "missing_job", jobId: "gates" });
  } else {
    if (!/^\s*if:\s*always\(\)\s*$/m.test(gatesBody)) {
      holes.push({ kind: "gates_missing_always" });
    }
    const needsMatch = gatesBody.match(/^\s*needs:\s*\[([^\]]*)\]\s*$/m);
    const expectedNeeds = [
      "affected-areas",
      ...jobs.map((j) => j.id),
    ];
    const actualNeeds = needsMatch
      ? needsMatch[1]!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (
      actualNeeds.length !== expectedNeeds.length ||
      actualNeeds.some((n, i) => n !== expectedNeeds[i])
    ) {
      holes.push({
        kind: "gates_needs",
        actual: actualNeeds,
        expected: expectedNeeds,
      });
    }
  }
  return holes;
}

/** ci.yml must declare each CI_JOBS id (+ gates aggregator). */
export function missingCiYamlJobs(
  yaml: string,
  jobs: readonly CiJobEntry[] = CI_JOBS,
): string[] {
  const missing: string[] = [];
  for (const job of jobs) {
    if (extractCiJobYaml(yaml, job.id) == null) missing.push(job.id);
  }
  if (extractCiJobYaml(yaml, "gates") == null) missing.push("gates");
  return missing;
}

/**
 * Ordered `run: pnpm <gate>` steps in the always-on job that belong to the
 * always-on gate set.
 */
export function ciYamlGateStepOrder(yaml: string): FullGateScript[] {
  const allowed = new Set(ciGatesInCiOrder());
  const body = extractCiJobYaml(yaml, "always-on") ?? "";
  const out: FullGateScript[] = [];
  for (const match of body.matchAll(YAML_PNPM_GATE_RE)) {
    const name = match[1]!;
    if (allowed.has(name as FullGateScript)) {
      out.push(name as FullGateScript);
    }
  }
  return out;
}

/** Live ci.yml always-on order must equal `ciGatesInCiOrder()`. */
export function ciYamlGateOrderMismatch(
  yaml: string,
): { actual: FullGateScript[]; expected: FullGateScript[] } | null {
  const actual = ciYamlGateStepOrder(yaml);
  const expected = [...ciGatesInCiOrder()];
  if (
    actual.length === expected.length &&
    actual.every((g, i) => g === expected[i])
  ) {
    return null;
  }
  return { actual, expected };
}

// ─── Path matching / affected areas ─────────────────────────────────────────

/** Minimatch-lite: `**` and `*` only; `/` is path separator. */
export function pathMatchesGlob(filePath: string, glob: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const g = glob.replace(/\\/g, "/");
  if (g.endsWith("/**")) {
    const prefix = g.slice(0, -3);
    return norm === prefix || norm.startsWith(prefix + "/");
  }
  if (g.endsWith("/")) {
    return norm === g.slice(0, -1) || norm.startsWith(g);
  }
  // Escape regex specials except * which we handle.
  let reSrc = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === "*" && g[i + 1] === "*") {
      reSrc += ".*";
      i++;
    } else if (ch === "*") {
      reSrc += "[^/]*";
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      reSrc += "\\" + ch;
    } else {
      reSrc += ch;
    }
  }
  return new RegExp(`^${reSrc}$`).test(norm);
}

export function pathMatchesAnyGlob(
  filePath: string,
  globs: readonly string[],
): boolean {
  return globs.some((g) => pathMatchesGlob(filePath, g));
}

export function areasMatchingPath(
  filePath: string,
  map: Record<AreaKey, AreaGateEntry> = AREA_GATE_MAP,
): AreaKey[] {
  return AREA_KEYS.filter((a) => pathMatchesAnyGlob(filePath, map[a].paths));
}

export function isCiConfigPath(filePath: string): boolean {
  return pathMatchesAnyGlob(filePath, CI_CONFIG_PATHS);
}

export type AffectedAreasResult = {
  /** Areas whose paths matched at least one changed file. */
  affected: AreaKey[];
  /** True when a changed file matched no area (fail-safe: run all toolchain jobs). */
  unmatched: boolean;
  /** True when a CI-config path changed (force all toolchain jobs). */
  ciConfig: boolean;
  /** Effective: run every toolchain job. */
  runAllToolchain: boolean;
  /** Toolchain job ids that should run. */
  toolchainJobs: CiJobId[];
};

/**
 * Compute which toolchain jobs a pull_request should run.
 * Non-PR callers pass `forceAll: true`.
 */
export function computeAffectedAreas(args: {
  changedFiles: readonly string[];
  forceAll?: boolean;
  map?: Record<AreaKey, AreaGateEntry>;
  jobs?: readonly CiJobEntry[];
}): AffectedAreasResult {
  const map = args.map ?? AREA_GATE_MAP;
  const jobs = args.jobs ?? CI_JOBS;
  if (args.forceAll) {
    return {
      affected: [...AREA_KEYS],
      unmatched: false,
      ciConfig: true,
      runAllToolchain: true,
      toolchainJobs: jobs.filter((j) => j.area != null).map((j) => j.id),
    };
  }
  const affectedSet = new Set<AreaKey>();
  let unmatched = false;
  let ciConfig = false;
  for (const file of args.changedFiles) {
    if (isCiConfigPath(file)) ciConfig = true;
    const areas = areasMatchingPath(file, map);
    if (areas.length === 0) unmatched = true;
    for (const a of areas) affectedSet.add(a);
  }
  const runAllToolchain = unmatched || ciConfig;
  const affected = AREA_KEYS.filter((a) => affectedSet.has(a));
  const toolchainJobs: CiJobId[] = [];
  for (const job of jobs) {
    if (job.area == null) continue;
    if (runAllToolchain || affectedSet.has(job.area)) {
      toolchainJobs.push(job.id);
    }
  }
  return {
    affected,
    unmatched,
    ciConfig,
    runAllToolchain,
    toolchainJobs,
  };
}

// ─── Aggregator ─────────────────────────────────────────────────────────────

export type JobConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "unknown";

export type AggregatorInput = {
  affectedAreas: JobConclusion;
  alwaysOn: JobConclusion;
  /** Per toolchain job id → conclusion. */
  toolchain: Readonly<Partial<Record<CiJobId, JobConclusion>>>;
  /** Job ids that were computed as affected (must succeed, not skip). */
  affectedToolchainJobs: readonly CiJobId[];
};

export type AggregatorDecision = {
  ok: boolean;
  reason: string;
};

/**
 * Pure aggregator: always-on must succeed; each toolchain job must succeed or
 * be skipped because its area was unaffected; affected-areas must succeed
 * (skipped / failure / cancelled / unknown are all red).
 */
export function decideGatesAggregator(
  input: AggregatorInput,
): AggregatorDecision {
  if (input.affectedAreas !== "success") {
    return {
      ok: false,
      reason: `affected-areas ${input.affectedAreas}`,
    };
  }
  if (input.alwaysOn !== "success") {
    return { ok: false, reason: `always-on ${input.alwaysOn}` };
  }
  const affected = new Set(input.affectedToolchainJobs);
  for (const jobId of CI_JOB_IDS) {
    if (jobId === "always-on") continue;
    const conclusion = input.toolchain[jobId] ?? "unknown";
    if (conclusion === "success") continue;
    if (conclusion === "skipped") {
      if (affected.has(jobId)) {
        return {
          ok: false,
          reason: `${jobId} skipped while affected`,
        };
      }
      continue;
    }
    return { ok: false, reason: `${jobId} ${conclusion}` };
  }
  return { ok: true, reason: "all required jobs green" };
}

// ─── Completeness (path closure) ────────────────────────────────────────────

export type AreaPathClosureHole = {
  area: AreaKey;
  file: string;
  reason: "matches_other_area_only";
};

/**
 * Every file in `closureFiles` for an area must match that area's paths or
 * match no area at all. Matching only another area is a hole.
 */
export function findAreaPathClosureHoles(args: {
  area: AreaKey;
  closureFiles: readonly string[];
  map?: Record<AreaKey, AreaGateEntry>;
}): AreaPathClosureHole[] {
  const map = args.map ?? AREA_GATE_MAP;
  const holes: AreaPathClosureHole[] = [];
  for (const file of args.closureFiles) {
    const matched = areasMatchingPath(file, map);
    if (matched.includes(args.area)) continue;
    if (matched.length === 0) continue;
    holes.push({
      area: args.area,
      file,
      reason: "matches_other_area_only",
    });
  }
  return holes;
}

// ─── Local gates:pr plan (same owner as CI job selection) ───────────────────

export type PrGatePlan = {
  affected: AreaKey[];
  unmatched: boolean;
  ciConfig: boolean;
  runAllToolchain: boolean;
  toolchainJobs: CiJobId[];
  /**
   * Gates CI would run for this change set: always-on ∪ affected toolchain
   * jobs, in canonical CI order. Sole input for `pnpm gates:pr`.
   */
  gates: FullGateScript[];
};

/**
 * Gate plan for a local change set. Derived only from `computeAffectedAreas`
 * + `CI_JOBS` — the same decision CI's affected-areas job uses.
 */
export function computePrGatePlan(args: {
  changedFiles: readonly string[];
  forceAll?: boolean;
  map?: Record<AreaKey, AreaGateEntry>;
  jobs?: readonly CiJobEntry[];
}): PrGatePlan {
  const jobs = args.jobs ?? CI_JOBS;
  const affected = computeAffectedAreas(args);
  const runIds = new Set<CiJobId>(["always-on", ...affected.toolchainJobs]);
  const wanted = new Set<FullGateScript>();
  for (const job of jobs) {
    if (!runIds.has(job.id)) continue;
    for (const g of job.gates) wanted.add(g);
  }
  return {
    affected: affected.affected,
    unmatched: affected.unmatched,
    ciConfig: affected.ciConfig,
    runAllToolchain: affected.runAllToolchain,
    toolchainJobs: affected.toolchainJobs,
    gates: fullGateSetInCiOrder(jobs).filter((g) => wanted.has(g)),
  };
}

/**
 * Host commands a toolchain-job gate needs before `pnpm <gate>` can run.
 * Absence must fail the named gate — never skip. Lists are complete: every
 * command the gate's entry script requires (e.g. Agave `solana-keygen` for stand).
 */
export const TOOLCHAIN_GATE_HOST_COMMANDS: Readonly<
  Partial<Record<ToolchainJobGateScript, readonly string[]>>
> = {
  "test:e2e": ["docker"],
  "test:svm": ["cargo"],
  "test:svm-stand": ["cargo", "solana-keygen"],
  "test:svm-ingest": ["docker"],
  "test:metadata-capture": ["docker"],
  "test:metadata-capture:replay": ["docker"],
};

export type MissingGateToolchain = {
  gate: FullGateScript;
  command: string;
};

/** Gates in `gates` whose declared host command is absent. */
export function findMissingGateToolchains(
  gates: readonly FullGateScript[],
  isCommandPresent: (command: string) => boolean,
  requirements: Readonly<
    Partial<Record<FullGateScript, readonly string[]>>
  > = TOOLCHAIN_GATE_HOST_COMMANDS,
): MissingGateToolchain[] {
  const missing: MissingGateToolchain[] = [];
  for (const gate of gates) {
    const commands = requirements[gate];
    if (commands == null) continue;
    for (const command of commands) {
      if (!isCommandPresent(command)) {
        missing.push({ gate, command });
      }
    }
  }
  return missing;
}


// ─── Docs area excluded from toolchain checkouts ────────────────────────────

/** Script CI toolchain jobs run after checkout to drop the docs area. */
export const CI_EXCLUDE_DOCS_AREA_SCRIPT =
  "scripts/ci-exclude-docs-area.ts" as const;

/**
 * Non-cone sparse-checkout patterns: keep the full tree, then negate every
 * docs-area path. Sole derivation from AREA_GATE_MAP.docs.paths — never hand-copy
 * into ci.yml.
 */
export function docsAreaSparseCheckoutPatterns(
  docsPaths: readonly string[] = AREA_GATE_MAP.docs.paths,
): string[] {
  const out: string[] = ["**"];
  for (const raw of docsPaths) {
    const g = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (g.endsWith("/**")) {
      const dir = g.slice(0, -3);
      out.push(`!/${dir}`);
      out.push(`!/${dir}/**`);
      continue;
    }
    out.push(`!/${g}`);
  }
  return out;
}

export type ToolchainDocsExcludeHole =
  | { kind: "missing_step"; jobId: CiJobId }
  | { kind: "step_after_gate"; jobId: CiJobId; gate: string };

/**
 * Every path-filtered CI job must run CI_EXCLUDE_DOCS_AREA_SCRIPT as the `run:`
 * command (not a comment) after Install and before its first `run: pnpm <gate>`.
 */
export function findToolchainDocsExcludeStepHoles(
  yaml: string,
  jobs: readonly CiJobEntry[] = CI_JOBS,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): ToolchainDocsExcludeHole[] {
  const holes: ToolchainDocsExcludeHole[] = [];
  const runRe = new RegExp(
    `^\\s*run:\\s*node\\s+--import\\s+tsx\\s+${CI_EXCLUDE_DOCS_AREA_SCRIPT.replace(
      /\./g,
      "\\.",
    )}\\s*$`,
    "m",
  );
  for (const job of jobs) {
    if (job.area == null) continue;
    const body = extractCiJobYaml(yaml, job.id);
    if (body == null) {
      holes.push({ kind: "missing_step", jobId: job.id });
      continue;
    }
    const runMatch = runRe.exec(body);
    if (runMatch == null) {
      holes.push({ kind: "missing_step", jobId: job.id });
      continue;
    }
    const scriptIdx = runMatch.index;
    const expected = expectedCiJobGateSteps(job, prereqs);
    const firstGate = expected[0];
    if (firstGate == null) continue;
    // First dedicated pnpm gate step in this job body.
    const gateRe =
      firstGate === "test"
        ? /^\s*run:\s*pnpm\s+test\s*$/m
        : new RegExp(
            `^\\s*run:\\s*pnpm\\s+${firstGate.replace(":", "\\:")}\\s*$`,
            "m",
          );
    const gateMatch = gateRe.exec(body);
    if (gateMatch != null && gateMatch.index < scriptIdx) {
      holes.push({
        kind: "step_after_gate",
        jobId: job.id,
        gate: firstGate,
      });
    }
  }
  return holes;
}

const SVM_DOC_INCLUDE = /\binclude_(?:str|bytes)!\s*\(/g;

export type SvmDocsIncludeHole = {
  file: string;
  includePath: string;
};

function matchingCloseParen(src: string, open: number): number {
  let depth = 0;
  let quote = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') quote = false;
      continue;
    }
    if (c === '"') {
      quote = true;
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Rust under svm/ must not include a docs-area path. The svm CI job removes
 * that area, and gates:pr cannot see the difference.
 */
export function findSvmDocsAreaIncludes(
  root: string,
  docsPaths: readonly string[] = AREA_GATE_MAP.docs.paths,
): SvmDocsIncludeHole[] {
  const holes: SvmDocsIncludeHole[] = [];
  const svm = path.join(root, "svm");
  const docsRoots = docsPaths.map((p) => p.replace(/\/\*\*$/, "").replace(/\\/g, "/"));
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "target" || ent.name === "node_modules") continue;
        walk(full);
        continue;
      }
      if (!ent.name.endsWith(".rs")) continue;
      const src = fs.readFileSync(full, "utf8");
      SVM_DOC_INCLUDE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SVM_DOC_INCLUDE.exec(src))) {
        const open = match.index + match[0].length - 1;
        const close = matchingCloseParen(src, open);
        if (close < 0) continue;
        const arg = src.slice(open + 1, close);
        const parts = [...arg.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((part) => part[1]!);
        if (parts.length === 0) continue;
        const candidates = parts.length === 1 ? parts : [...parts, parts.join("")];
        for (const includePath of candidates) {
          const resolved = path.resolve(path.dirname(full), includePath);
          const rel = path.relative(root, resolved).replace(/\\/g, "/");
          const hitsDocs = docsRoots.some(
            (docs) => rel === docs || rel.startsWith(`${docs}/`) || includePath.includes("docs/"),
          );
          if (hitsDocs) {
            holes.push({
              file: path.relative(root, full).replace(/\\/g, "/"),
              includePath,
            });
            break;
          }
        }
      }
    }
  };
  walk(svm);
  return holes;
}
