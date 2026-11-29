/**
 * Sole owner: trunk CI reachability vs deploy-machine vs toolchain exclusions.
 *
 * - `test:ci` = test:verify ∖ DEPLOY_MACHINE_VERIFY_SUITES (never a second file list).
 * - CI_GATE_SCRIPTS = package.json scripts trunk CI runs (YAML names these scripts).
 * - TOOLCHAIN_GATES = gates needing cargo/BPF, solana-test-validator, or Docker/Postgres.
 * - POSITIONED_GATES = compile / typecheck / lint / build with CI position relative
 *   to CI_GATE_SCRIPTS. Full gate set = POSITIONED ∪ CI_GATE_SCRIPTS ∪ TOOLCHAIN.
 * - AREA_GATE_MAP = per-area contributor shortcuts (`gates:<area>`); #24 may add
 *   path filters as a new field on each entry without restructuring.
 *
 * Every suite under test/ (*.test.ts) must be reachable from a CI gate script
 * (incl. Hardhat via bare `test`), a TOOLCHAIN gate, or the deploy-machine enumerator.
 * `test:verify` is not a full-gate-set member (CI already runs its runnable part as test:ci).
 */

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
 * Trunk CI steps named only in ci.yml today; position is relative to CI_GATE_SCRIPTS.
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
 * Ordered trunk-CI test steps after lint (before build). YAML must invoke each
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

/**
 * Gates that need external tooling — mandatory on the deploy machine, not trunk CI.
 * One reason per gate.
 */
export const TOOLCHAIN_GATES = {
  "test:svm": "cargo + BPF toolchain",
  "test:svm-stand": "solana-test-validator",
  "test:svm-ingest":
    "Docker Postgres for PG sentinels (gate not split this unit)",
  "test:e2e": "Hardhat node + Docker Postgres + Ponder (strict e2e)",
} as const;

export type ToolchainGateScript = keyof typeof TOOLCHAIN_GATES;

export type FullGateScript =
  | PositionedGateScript
  | CiGateScript
  | ToolchainGateScript;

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

/** Canonical CI order: positioned-before → CI_GATE_SCRIPTS → positioned-after → TOOLCHAIN. */
export function fullGateSetInCiOrder(): readonly FullGateScript[] {
  const before = (
    Object.keys(POSITIONED_GATES) as PositionedGateScript[]
  ).filter((g) => POSITIONED_GATES[g] === "before");
  const after = (
    Object.keys(POSITIONED_GATES) as PositionedGateScript[]
  ).filter((g) => POSITIONED_GATES[g] === "after");
  return [
    ...before,
    ...CI_GATE_SCRIPTS,
    ...after,
    ...(Object.keys(TOOLCHAIN_GATES) as ToolchainGateScript[]),
  ];
}

export function fullGateSet(): ReadonlySet<FullGateScript> {
  return new Set(fullGateSetInCiOrder());
}

/** Trunk CI gates only (no TOOLCHAIN) in canonical order. */
export function ciGatesInCiOrder(): readonly FullGateScript[] {
  const toolchain = new Set<string>(Object.keys(TOOLCHAIN_GATES));
  return fullGateSetInCiOrder().filter((g) => !toolchain.has(g));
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

export const AREA_KEYS = ["app", "contracts", "svm", "indexer"] as const;

export type AreaKey = (typeof AREA_KEYS)[number];

export type AreaGateEntry = {
  gates: readonly FullGateScript[];
};

/**
 * Per-area gate lists for `pnpm gates:<area>`. Grouping follows
 * docs/engineering/gates.md. `app` must contain no TOOLCHAIN_GATES member.
 * Prerequisites (e.g. `compile` for `test:ci`) are added by
 * `areaGatesInCiOrder` — do not hand-copy them into every area.
 */
export const AREA_GATE_MAP: Record<AreaKey, AreaGateEntry> = {
  app: {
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
    gates: [
      "typecheck",
      "lint",
      "build",
      "test:ci",
      "test:unit",
      "test:ponder",
      "test:svm-ingest",
    ],
  },
};

/** Area gates closed under prerequisites, in canonical CI order. */
export function areaGatesInCiOrder(
  area: AreaKey,
  map: Record<AreaKey, AreaGateEntry> = AREA_GATE_MAP,
  prereqs: Partial<
    Record<FullGateScript, readonly FullGateScript[]>
  > = GATE_PREREQUISITES,
): FullGateScript[] {
  const wanted = closeUnderPrerequisites(map[area].gates, prereqs);
  return fullGateSetInCiOrder().filter((g) => wanted.has(g));
}

export type AreaMembershipHole =
  | { kind: "orphan_gate"; gate: FullGateScript }
  | { kind: "unknown_gate"; area: AreaKey; gate: string }
  | { kind: "app_toolchain"; gate: FullGateScript }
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
 * Every full-set gate ∈ ≥1 area; union = full set; app ∩ TOOLCHAIN = ∅;
 * prerequisites precede dependents in canonical order; every area's resolved
 * list (via `closurePrereqs`) is closed under `requiredPrereqs`.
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
): AreaMembershipHole[] {
  const full = fullGateSet();
  const holes: AreaMembershipHole[] = [];
  const covered = new Set<FullGateScript>();
  const toolchain = new Set<string>(Object.keys(TOOLCHAIN_GATES));
  const order = fullGateSetInCiOrder();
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
      if (area === "app" && toolchain.has(gate)) {
        holes.push({ kind: "app_toolchain", gate: gate as FullGateScript });
      }
    }
    const resolved = new Set(
      areaGatesInCiOrder(area, map, closurePrereqs),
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
 * asserting once the directory is missing. Such a suite must not be CI-runnable —
 * green-by-absence is worse than missing from CI.
 */
export function isVacuousGreenOnAbsentDeploymentsSource(
  source: string,
): boolean {
  if (!/deployments\b/.test(source)) return false;
  // Nested join(ROOT, "deployments") — scan to `;`, not bare `[^)]*`.
  return /if\s*\(\s*!\s*(?:fs\.)?existsSync\s*\([^;]{0,200}?deployments[^;]{0,80}?\)\s*(?:\{\s*)?return\b/.test(
    source,
  );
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
  const body = scripts[scriptName];
  if (body == null) {
    throw new Error(`package.json scripts missing ${scriptName}`);
  }
  return parseTestFilesFromScriptBody(body);
}

/** Files covered by a TOOLCHAIN gate (cargo `test:svm` contributes none). */
export function filesForToolchainGate(
  scriptName: ToolchainGateScript,
  scripts: Record<string, string>,
): string[] {
  const body = scripts[scriptName];
  if (body == null) return [];
  return parseTestFilesFromScriptBody(body);
}

export function ciReachableTestFiles(
  scripts: Record<string, string>,
): Set<string> {
  const out = new Set<string>();
  for (const gate of CI_GATE_SCRIPTS) {
    for (const f of filesForCiGateScript(gate, scripts)) out.add(f);
  }
  return out;
}

export function toolchainReachableTestFiles(
  scripts: Record<string, string>,
): Set<string> {
  const out = new Set<string>();
  for (const gate of Object.keys(TOOLCHAIN_GATES) as ToolchainGateScript[]) {
    for (const f of filesForToolchainGate(gate, scripts)) out.add(f);
  }
  return out;
}

export type CiReachabilityHole = {
  file: string;
  reason: "unreachable";
};

/**
 * Every suite file must be in CI ∪ TOOLCHAIN ∪ deploy-machine.
 * Intentional Hardhat∩verify dual-home is fine (both are CI-reachable).
 */
export function findCiReachabilityHoles(args: {
  allTestFiles: readonly string[];
  scripts: Record<string, string>;
}): CiReachabilityHole[] {
  const ci = ciReachableTestFiles(args.scripts);
  const toolchain = toolchainReachableTestFiles(args.scripts);
  const machine = new Set<string>(DEPLOY_MACHINE_VERIFY_SUITES);
  const holes: CiReachabilityHole[] = [];
  for (const file of args.allTestFiles) {
    if (ci.has(file) || toolchain.has(file) || machine.has(file)) continue;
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
 * ci.yml must invoke each CI_GATE_SCRIPTS member and each POSITIONED_GATES
 * member via a dedicated `run: pnpm <name>`.
 */
export function missingCiYamlGateSteps(yaml: string): string[] {
  const missing: string[] = [];
  for (const gate of Object.keys(POSITIONED_GATES) as PositionedGateScript[]) {
    if (!yamlHasPnpmGateStep(yaml, gate)) missing.push(gate);
  }
  for (const gate of CI_GATE_SCRIPTS) {
    if (!yamlHasPnpmGateStep(yaml, gate)) missing.push(gate);
  }
  return missing;
}

const YAML_PNPM_GATE_RE = /^\s*run:\s*pnpm\s+(\S+)\s*$/gm;

/**
 * Ordered `run: pnpm <gate>` steps in YAML that belong to the trunk CI gate set
 * (positioned ∪ CI_GATE_SCRIPTS). TOOLCHAIN gates are ignored if present.
 */
export function ciYamlGateStepOrder(yaml: string): FullGateScript[] {
  const allowed = new Set(ciGatesInCiOrder());
  const out: FullGateScript[] = [];
  for (const match of yaml.matchAll(YAML_PNPM_GATE_RE)) {
    const name = match[1]!;
    if (allowed.has(name as FullGateScript)) {
      out.push(name as FullGateScript);
    }
  }
  return out;
}

/** Live ci.yml order must equal `ciGatesInCiOrder()`. */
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
