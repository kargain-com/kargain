/**
 * Trunk CI + deploy workflows: isolation, gates-before-SSH, verify∖CI partition.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

import {
  CI_GATE_SCRIPTS,
  CI_JOBS,
  DEPLOY_MACHINE_VERIFY_SUITES,
  TOOLCHAIN_JOB_GATES,
  ciReachableTestFiles,
  ciRunnableVacuousDeploymentsViolation,
  ciVerifyMembers,
  CI_EXCLUDE_DOCS_AREA_SCRIPT,
  docsAreaSparseCheckoutPatterns,
  extractCiJobYaml,
  findCiJobOverlapHoles,
  findCiYamlJobMismatches,
  findToolchainDocsExcludeStepHoles,
  findVerifyPartitionHoles,
  isVacuousGreenOnAbsentDeploymentsSource,
  missingCiYamlGateSteps,
  missingCiYamlJobs,
  parseVerifyMembers,
} from "../lib/architecture/ci-verify-partition.ts";
import {
  PONDER_EXECUTABLE_ARTIFACTS,
  collectPonderGraph,
} from "../scripts/lib/ponder-executable-fingerprint.ts";
import {
  parseWorkflowPushPaths,
  uncoveredWorkflowInputs,
  workflowPathsCover,
} from "../scripts/lib/workflow-push-paths.ts";
import {
  excludeDocsAreaFromCheckout,
} from "../scripts/ci-exclude-docs-area.ts";
import {
  collectStaticImportClosure,
  resolveSvmIngestStartEntry,
} from "./policy-scan-helpers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS_DIR = join(ROOT, ".github/workflows");
const CI_WF = join(WORKFLOWS_DIR, "ci.yml");
const PONDER_WF = join(WORKFLOWS_DIR, "deploy-ponder.yml");
const PONDER_HOST_SCRIPT = join(ROOT, "scripts/ponder-deploy.sh");
const SVM_WF = join(WORKFLOWS_DIR, "deploy-svm-ingest.yml");
const PKG = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
) as {
  scripts: Record<string, string>;
  packageManager?: string;
  engines?: { node?: string };
  devDependencies?: Record<string, string>;
};
const NODE_VERSION_FILE = join(ROOT, ".node-version");
const NODE_VERSION_EXACT = /^\d+\.\d+\.\d+\n?$/;

/** Local reusable workflow or owner/repo@<40-hex> # vX.Y.Z */
const PINNED_USES =
  /^(?:\.\/\S+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+)$/;

const PROVIDER_CANARIES_WF = join(WORKFLOWS_DIR, "provider-canaries.yml");
const INDEXER_LIVENESS_WF = join(WORKFLOWS_DIR, "indexer-liveness.yml");

/** Per-job `permissions:` blocks (4-space job indent, 6-space entries), in file order. */
function jobPermissionBlocks(
  yaml: string,
): { job: string; permissions: string[] }[] {
  const out: { job: string; permissions: string[] }[] = [];
  let job: string | null = null;
  let inPermissions = false;
  for (const line of yaml.split("\n")) {
    const j = /^ {2}([\w-]+):\s*$/.exec(line);
    if (j) {
      job = j[1]!;
      inPermissions = false;
      continue;
    }
    if (job == null) continue;
    if (/^ {4}permissions:\s*$/.test(line)) {
      out.push({ job, permissions: [] });
      inPermissions = true;
      continue;
    }
    const entry = /^ {6}(\S.*?)\s*$/.exec(line);
    if (inPermissions && entry) {
      out[out.length - 1]!.permissions.push(entry[1]!);
    } else if (/^ {4}\S/.test(line)) {
      inPermissions = false;
    }
  }
  return out;
}

const TOP_LEVEL_CONTENTS_READ = /^permissions:\n {2}contents: read\n/m;

function workflowUsesRefs(yaml: string): string[] {
  const refs: string[] = [];
  for (const line of yaml.split("\n")) {
    // Optional list-item dash: "- uses: …" as well as indented "uses: …".
    const m = line.match(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/);
    if (m) refs.push(m[1]!);
  }
  return refs;
}

function workflowYamlFiles(): string[] {
  return readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();
}

function unpinnedUsesRefs(yaml: string): string[] {
  return workflowUsesRefs(yaml).filter((ref) => !PINNED_USES.test(ref));
}

function lacksTopLevelContentsRead(yaml: string): boolean {
  return !TOP_LEVEL_CONTENTS_READ.test(yaml);
}

/** Writer inputs plus the deploy tooling: host script and the step closure. */
function ponderDeployInputs(root: string): string[] {
  const graph = collectPonderGraph(root).executable;
  const tooling = collectPonderGraph(root, {
    apiEntries: ["scripts/ponder-deploy-step.ts"],
  }).executable;
  return [
    ...new Set([
      ...graph,
      ...tooling,
      ...PONDER_EXECUTABLE_ARTIFACTS,
      "package.json",
      "scripts/ponder-deploy.sh",
    ]),
  ].sort();
}

function svmIngestDeployInputs(root: string): string[] {
  const entry = resolveSvmIngestStartEntry(root);
  const closure = collectStaticImportClosure(entry, { rootDir: root });
  return [
    ...new Set([
      ...closure,
      "Dockerfile.svm-ingest",
      "package.json",
      "pnpm-lock.yaml",
    ]),
  ].sort();
}

const PONDER_HOST_EXEC =
  'exec scripts/ponder-deploy.sh "$PONDER_OPERATION" kargain kargain-ponder';

const DEPLOY_GIT_FETCH_MASTER =
  'git fetch "${{ github.server_url }}/${{ github.repository }}.git" master';

/**
 * ADR 0016 §e: after the lock, the Ponder SSH script only fetches, checks out
 * the pinned SHA and execs the tracked host script.
 */
export function ponderRemoteScriptDefect(script: string): string | null {
  for (const line of deployScriptActiveLines(script).map((l) => l.trim())) {
    if (/\$\{\{/.test(line) && line !== DEPLOY_GIT_FETCH_MASTER) {
      return "deploy remote script must not interpolate a workflow expression";
    }
  }
  const lines = deployScriptActiveLines(script).map((l) => l.trim());
  const flockEnd = lines.findIndex((l) => l === "fi");
  const tail = lines.slice(flockEnd + 1);
  const expected = [
    DEPLOY_GIT_FETCH_MASTER,
    'git checkout --force "$DEPLOY_SHA"',
    PONDER_HOST_EXEC,
  ];
  if (flockEnd < 0 || JSON.stringify(tail) !== JSON.stringify(expected)) {
    return "ponder remote script must be lock, fetch, checkout, exec scripts/ponder-deploy.sh";
  }
  return null;
}

/**
 * ADR 0016 §e/§l: the deploy job opens SSH only — no Node, install or digest
 * step — and passes `operation` through env, defaulting to deploy.
 */
export function ponderDeployJobDefect(yamlText: string): string | null {
  const doc = yaml.load(yamlText) as Record<string, unknown> | null;
  const on = (doc?.on ?? {}) as Record<string, unknown>;
  const dispatch = (on.workflow_dispatch ?? {}) as Record<string, unknown>;
  const inputs = (dispatch.inputs ?? {}) as Record<string, unknown>;
  const operation = (inputs.operation ?? {}) as Record<string, unknown>;
  if (
    operation.type !== "choice" ||
    JSON.stringify(operation.options) !== JSON.stringify(["deploy", "rollback"]) ||
    operation.default !== "deploy"
  ) {
    return "workflow_dispatch lacks the operation choice deploy|rollback";
  }
  const jobs = (doc?.jobs ?? {}) as Record<string, unknown>;
  const deploy = (jobs.deploy ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(deploy.steps)
    ? (deploy.steps as Record<string, unknown>[])
    : [];
  for (const step of steps) {
    const uses = typeof step.uses === "string" ? step.uses : "";
    const run = typeof step.run === "string" ? step.run : "";
    if (/actions\/(?:setup-node|checkout)@/.test(uses)) {
      return `deploy job must not use ${uses.split("@")[0]}`;
    }
    if (/\b(?:pnpm|node|corepack)\b/.test(run)) {
      return "deploy job must not run node, pnpm or corepack";
    }
  }
  const ssh = steps.find(
    (s) => typeof s.uses === "string" && s.uses.includes("appleboy/ssh-action"),
  );
  const env = (ssh?.env ?? {}) as Record<string, unknown>;
  const withBlock = (ssh?.with ?? {}) as Record<string, unknown>;
  if (env.PONDER_OPERATION !== "${{ inputs.operation || 'deploy' }}") {
    return "SSH step must pass PONDER_OPERATION through env";
  }
  const envs = String(withBlock.envs ?? "").split(",");
  if (!envs.includes("PONDER_OPERATION") || !envs.includes("DEPLOY_SHA")) {
    return "SSH step envs must forward DEPLOY_SHA and PONDER_OPERATION";
  }
  return null;
}

const BASH_BUILTINS = new Set([
  "if", "then", "else", "elif", "fi", "case", "esac", "for", "in", "while",
  "until", "do", "done", "function", "!", "{", "}", "[", "[[", "]]", ":",
  "set", "shopt", "local", "export", "read", "printf", "echo", "exit",
  "return", "exec", "cd", "true", "false", "test", "shift", "break",
  "continue", "trap", "wait", "kill", "type", "command", "builtin", "unset",
  "declare", "readonly", "eval", "source", ".", "pwd", "getopts", "umask",
]);

/** First words of every simple command in a bash script (approximate, line-based). */
export function bashCommandWords(script: string): string[] {
  const words: string[] = [];
  for (const raw of deployScriptActiveLines(script.replace(/\\\n/g, " "))) {
    const line = raw
      .replace(/^\s*[A-Za-z_]\w*=\([^)]*\)\s*$/, "")
      .replace(/^\s*\w+\(\)\s*\{\s*$/, "")
      .replace(/"\$\{(\w+)\[@\]\}"/g, "@array:$1")
      .replace(/\$\{[^}]*\}/g, "$v")
      .replace(/'[^']*'/g, "''")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/^\s*[\w.*-]+(?:\s*\|\s*[\w.*-]+)*\)\s*/, "");
    for (let seg of line.split(/\$\(|<\(|\|\||&&|[|;]/)) {
      seg = seg.trim().replace(/^[()]+/, "").trim();
      while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s*/.test(seg)) {
        seg = seg.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s*/, "");
      }
      const word = seg.split(/\s+/)[0] ?? "";
      if (word === "" || word.startsWith("<") || word.startsWith(">")) continue;
      words.push(word);
    }
  }
  return words;
}

/**
 * ADR 0016 §e/§l: the host script uses git, docker and bash builtins only
 * (no python3, host node, or host scripts mount), builds from a clean
 * archive, never `docker compose build`, recreates with `--no-build`, and
 * prunes images by label only.
 */
export function ponderHostScriptDefect(script: string): string | null {
  const functions = new Set(
    [...script.matchAll(/^([a-z_][a-z0-9_]*)\(\)\s*\{/gm)].map((m) => m[1]!),
  );
  const dockerArrays = new Set(
    [...script.matchAll(/^\s*([a-z_][a-z0-9_]*)=\(docker\b/gm)].map((m) => m[1]!),
  );
  for (const word of bashCommandWords(script)) {
    if (BASH_BUILTINS.has(word) || functions.has(word)) continue;
    if (word === "git" || word === "docker") continue;
    if (word.startsWith("@array:") && dockerArrays.has(word.slice(7))) continue;
    return `ponder host script runs ${word}`;
  }
  if (/\/app\/scripts/.test(script) || /-v\s+\S*scripts/.test(script)) {
    return "ponder host script must not mount host scripts";
  }
  if (/compose\S*\s+build\b|"\$\{compose\[@\]\}"\s+build\b/.test(script)) {
    return "ponder host script must not run docker compose build";
  }
  if (!/^git archive "\$commit" \| docker build -f Dockerfile\.ponder\b/m.test(script)) {
    return "ponder host script must build from git archive";
  }
  if (!/up -d --no-build --force-recreate ponder\b/.test(script)) {
    return "ponder host script must recreate with --no-build";
  }
  for (const m of script.matchAll(/docker image prune[^\n]*/g)) {
    if (!/--filter "label=com\.kargain\.ponder\.repository=\$repo"/.test(m[0])) {
      return "ponder host script prunes images without the repository label";
    }
  }
  return null;
}

const DEPLOY_WORKFLOW_FILES = [
  "deploy-ponder.yml",
  "deploy-svm-ingest.yml",
] as const;

const EXPECTED_CONCURRENCY_GROUP: Record<
  (typeof DEPLOY_WORKFLOW_FILES)[number],
  string
> = {
  "deploy-ponder.yml": "deploy-ponder",
  "deploy-svm-ingest.yml": "deploy-svm-ingest",
};

const LOCK_FAILURE_MESSAGE =
  "deploy_lock_not_acquired: waited 900s for .deploy.lock";

const HOST_SCRIPTS_MOUNT = "-v /opt/kargain/scripts:/app/scripts:ro";

/** Non-empty, non-comment lines (order preserved). */
export function deployScriptActiveLines(script: string): string[] {
  return script.split("\n").filter((line) => {
    const t = line.trim();
    return t.length > 0 && !t.startsWith("#");
  });
}

/** Per-service job concurrency with cancel-in-progress: false. */
export function deployConcurrencyDefect(
  yamlText: string,
  expectedGroup: string,
): string | null {
  const doc = yaml.load(yamlText);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return `deploy job lacks concurrency group ${expectedGroup}`;
  }
  const jobs = (doc as Record<string, unknown>).jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) {
    return `deploy job lacks concurrency group ${expectedGroup}`;
  }
  const deploy = (jobs as Record<string, unknown>).deploy;
  if (!deploy || typeof deploy !== "object" || Array.isArray(deploy)) {
    return `deploy job lacks concurrency group ${expectedGroup}`;
  }
  const concurrency = (deploy as Record<string, unknown>).concurrency;
  if (!concurrency || typeof concurrency !== "object" || Array.isArray(concurrency)) {
    return `deploy job lacks concurrency group ${expectedGroup}`;
  }
  const c = concurrency as Record<string, unknown>;
  if (c.group !== expectedGroup) {
    return `deploy job lacks concurrency group ${expectedGroup}`;
  }
  if (c["cancel-in-progress"] !== false) {
    return "deploy job concurrency must set cancel-in-progress: false";
  }
  return null;
}

/**
 * Extracted remote script: set -euo pipefail must be the first active statement.
 */
export function deployScriptPipefailDefect(script: string): string | null {
  const lines = deployScriptActiveLines(script);
  if (lines[0]?.trim() !== "set -euo pipefail") {
    return "deploy script lacks set -euo pipefail as first statement";
  }
  return null;
}

/**
 * Extracted remote script: exec + flock -w 900 + refusal before any git/docker.
 */
export function deployScriptLockDefect(script: string): string | null {
  const lines = deployScriptActiveLines(script);
  const execIdx = lines.findIndex((l) => /exec 9>\.deploy\.lock/.test(l));
  const flockIdx = lines.findIndex((l) => /flock -w 900 9/.test(l));
  const refusalIdx = lines.findIndex((l) => l.includes(LOCK_FAILURE_MESSAGE));
  if (execIdx < 0 || flockIdx < 0 || refusalIdx < 0) {
    return "deploy script lacks .deploy.lock flock";
  }
  // git/docker at the start of a command, including right after $( …
  const firstGitOrDocker = lines.findIndex((l) =>
    /(?:^|\$\()\s*(?:git|docker)\b/.test(l.trim()),
  );
  if (
    firstGitOrDocker >= 0 &&
    (firstGitOrDocker < execIdx ||
      firstGitOrDocker < flockIdx ||
      firstGitOrDocker < refusalIdx)
  ) {
    return "deploy script acquires lock after git or docker";
  }
  return null;
}

export function deployScriptGitPullDefect(script: string): string | null {
  if (/\bgit\s+pull\b/.test(script)) {
    return "deploy script must not use git pull";
  }
  return null;
}

/**
 * command_timeout must sit on each appleboy SSH step's own with: block
 * (ADR 0016 §k: 45m for ponder; 30m for svm-ingest).
 */
export function deploySshCommandTimeoutDefect(
  yamlText: string,
  expected: string,
): string | null {
  const lacks = `deploy SSH step lacks command_timeout: ${expected}`;
  const doc = yaml.load(yamlText);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return lacks;
  }
  const jobs = (doc as Record<string, unknown>).jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) {
    return lacks;
  }
  const deploy = (jobs as Record<string, unknown>).deploy;
  if (!deploy || typeof deploy !== "object" || Array.isArray(deploy)) {
    return lacks;
  }
  const steps = (deploy as Record<string, unknown>).steps;
  if (!Array.isArray(steps)) {
    return lacks;
  }
  let sshSteps = 0;
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const uses = (step as Record<string, unknown>).uses;
    const isSsh =
      typeof uses === "string" && uses.includes("appleboy/ssh-action");
    if (!isSsh) continue;
    sshSteps += 1;
    const withBlock = (step as Record<string, unknown>).with;
    if (!withBlock || typeof withBlock !== "object" || Array.isArray(withBlock)) {
      return lacks;
    }
    if ((withBlock as Record<string, unknown>).command_timeout !== expected) {
      return lacks;
    }
  }
  if (sshSteps === 0) {
    return lacks;
  }
  return null;
}

/** Evidence lines on the extracted script: shapes + ready=status not ready=ok. */
export function deployScriptEvidenceDefect(
  script: string,
  opts: { service: "svm-ingest" },
): string | null {
  if (/ready=\S+\s+ok\b/.test(script)) {
    return "deploy evidence must use ready=<service> status=<code> not ready=… ok";
  }
  if (!/deploy_evidence outcome=recreated/.test(script)) {
    return "deploy script lacks deploy_evidence outcome=recreated";
  }
  const readyRe = new RegExp(
    `deploy_evidence ready=${opts.service} status=`,
  );
  if (!readyRe.test(script)) {
    return `deploy script lacks deploy_evidence ready=${opts.service} status=`;
  }
  if (!/deploy_evidence preflight=ok/.test(script)) {
    return "deploy script lacks deploy_evidence preflight=ok";
  }
  // ADR 0020: same deploy recreates metadata-capture and records its ready line.
  if (opts.service === "svm-ingest") {
    if (!/deploy_evidence ready=metadata-capture status=/.test(script)) {
      return "deploy script lacks deploy_evidence ready=metadata-capture status=";
    }
    if (
      !/^docker compose up -d --force-recreate svm-ingest metadata-capture\b/m.test(
        script,
      )
    ) {
      return "deploy script must recreate svm-ingest and metadata-capture together";
    }
    if (!/deploy_evidence image=svm-ingest id=/.test(script)) {
      return "deploy script lacks deploy_evidence image=svm-ingest id=";
    }
    if (!/deploy_evidence image=metadata-capture id=/.test(script)) {
      return "deploy script lacks deploy_evidence image=metadata-capture id=";
    }
  }
  return null;
}

/**
 * ADR 0012: preflight between `docker compose build <service>` and `up`,
 * exact compose run shape, no host scripts mount on the preflight.
 */
export function deployScriptPreflightAdjacencyDefect(
  script: string,
  service: "svm-ingest",
): string | null {
  const lines = deployScriptActiveLines(script);
  const buildRe = new RegExp(
    String.raw`^docker compose build ${service}\b`,
  );
  const preflightRe = new RegExp(
    String.raw`docker compose run --rm --no-deps --entrypoint node ${service} --import tsx scripts/${service}-deploy-preflight\.ts`,
  );
  // svm-ingest deploy also recreates metadata-capture (ADR 0020); allow trailing services.
  const upRe = new RegExp(
    String.raw`^docker compose up -d --force-recreate ${service}\b`,
  );

  let buildIdx = -1;
  let preflightIdx = -1;
  let upIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (buildIdx < 0 && buildRe.test(line)) buildIdx = i;
    if (preflightIdx < 0 && preflightRe.test(line)) preflightIdx = i;
    if (upIdx < 0 && upRe.test(line)) upIdx = i;
  }
  if (buildIdx < 0) {
    return `deploy script lacks docker compose build ${service}`;
  }
  if (preflightIdx < 0) {
    return `deploy script lacks preflight between build and up for ${service}`;
  }
  if (upIdx < 0) {
    return `deploy script lacks docker compose up for ${service}`;
  }
  if (!(buildIdx < preflightIdx && preflightIdx < upIdx)) {
    return `deploy script must run preflight between build and up for ${service}`;
  }
  // Preflight must not mount host scripts (image copy only).
  const preflightWindow = lines.slice(buildIdx, upIdx + 1).join("\n");
  if (
    preflightWindow.includes("deploy-preflight") &&
    preflightWindow.includes(HOST_SCRIPTS_MOUNT) &&
    /deploy-preflight[\s\S]*?\/opt\/kargain\/scripts/.test(preflightWindow)
  ) {
    return `deploy preflight for ${service} must not mount host scripts`;
  }
  return null;
}

/**
 * ADR 0012: the preflight `if ! …; then` branch must print
 * `deploy_evidence outcome=refused` and `exit 1` before `fi` (stops before `up`).
 */
export function deployScriptPreflightRefusalDefect(
  script: string,
): string | null {
  const branchRe =
    /if ! docker compose run --rm --no-deps --entrypoint node \S+ --import tsx scripts\/\S+-deploy-preflight\.ts; then\r?\n([\s\S]*?)\r?\n\s*fi\b/;
  const match = script.match(branchRe);
  if (!match) {
    return "deploy script lacks preflight refusal then-branch";
  }
  const body = match[1]!;
  if (!/echo ["']deploy_evidence outcome=refused["']/.test(body)) {
    return "deploy script lacks deploy_evidence outcome=refused";
  }
  if (!/^\s*exit 1\s*$/m.test(body)) {
    return "deploy script preflight refusal branch must exit 1 before up";
  }
  return null;
}

/**
 * commit= and node= must be measured: git rev-parse HEAD after checkout;
 * docker compose exec -T <service> node --version (not a fresh docker run).
 */
export function deployScriptEvidenceSourcesDefect(
  script: string,
  service: "svm-ingest",
): string | null {
  if (/deploy_evidence commit=\$DEPLOY_SHA\b/.test(script)) {
    return "deploy evidence commit must come from git rev-parse HEAD";
  }
  if (!/DEPLOYED_COMMIT=\$\(git rev-parse HEAD\)/.test(script)) {
    return "deploy evidence commit must come from git rev-parse HEAD";
  }
  if (!/deploy_evidence commit=\$DEPLOYED_COMMIT\b/.test(script)) {
    return "deploy evidence commit must come from git rev-parse HEAD";
  }
  const execRe = new RegExp(
    String.raw`NODE_VER=\$\(docker compose exec -T ${service} node --version\)`,
  );
  if (!execRe.test(script)) {
    return `deploy evidence node must come from docker compose exec -T ${service}`;
  }
  if (/NODE_VER=\$\(docker run\b/.test(script)) {
    return `deploy evidence node must come from docker compose exec -T ${service}`;
  }
  return null;
}

/**
 * Every readiness probe docker run must mount the host checkout scripts over
 * /app/scripts so the probe version cannot drift from the deployed commit.
 */
export function deployScriptScriptsMountDefect(script: string): string | null {
  const runs = script.match(
    /docker run[\s\S]*?--import tsx \/app\/scripts\/\S*ready-probe\.ts/g,
  );
  if (!runs || runs.length === 0) {
    return "deploy probe invocations must mount host scripts over /app/scripts";
  }
  for (const run of runs) {
    if (!run.includes(HOST_SCRIPTS_MOUNT)) {
      return "deploy probe invocations must mount host scripts over /app/scripts";
    }
  }
  return null;
}

/** Extract appleboy remote `script:` bodies from a deploy workflow. */
export function extractDeployRemoteScripts(yamlText: string): string[] {
  const doc = yaml.load(yamlText);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
  const jobs = (doc as Record<string, unknown>).jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) return [];
  const deploy = (jobs as Record<string, unknown>).deploy;
  if (!deploy || typeof deploy !== "object" || Array.isArray(deploy)) return [];
  const steps = (deploy as Record<string, unknown>).steps;
  if (!Array.isArray(steps)) return [];
  const out: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const withBlock = (step as Record<string, unknown>).with;
    if (!withBlock || typeof withBlock !== "object" || Array.isArray(withBlock)) {
      continue;
    }
    const script = (withBlock as Record<string, unknown>).script;
    if (typeof script === "string" && script.trim().length > 0) {
      out.push(script);
    }
  }
  return out;
}

export function bashSyntaxDefect(script: string): string | null {
  const result = spawnSync("bash", ["-n"], {
    input: script,
    encoding: "utf8",
  });
  if (result.status === 0) return null;
  const detail = (result.stderr || result.stdout || "bash -n failed").trim();
  return `deploy remote script fails bash -n: ${detail}`;
}

export function listDeployWorkflowFiles(): string[] {
  return DEPLOY_WORKFLOW_FILES.filter((name) =>
    readdirSync(WORKFLOWS_DIR).includes(name),
  );
}

/** Owner file must be exact x.y.z (optional trailing newline). */
export function nodeVersionOwnerDefect(raw: string): string | null {
  if (!NODE_VERSION_EXACT.test(raw)) {
    return "node-version owner must be exact x.y.z";
  }
  return null;
}

export function readNodeVersionOwner(): string {
  const raw = readFileSync(NODE_VERSION_FILE, "utf8");
  const defect = nodeVersionOwnerDefect(raw);
  assert.equal(defect, null, defect ?? undefined);
  return raw.trim();
}

type SetupNodeStep = {
  uses?: string;
  with?: Record<string, unknown>;
};

/** Collect every actions/setup-node step (jobs.*.steps or a bare steps list). */
export function collectSetupNodeSteps(yamlText: string): SetupNodeStep[] {
  const doc = yaml.load(yamlText);
  const out: SetupNodeStep[] = [];

  function scanSteps(steps: unknown): void {
    if (!Array.isArray(steps)) return;
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const uses = (step as SetupNodeStep).uses;
      if (typeof uses === "string" && uses.startsWith("actions/setup-node@")) {
        out.push(step as SetupNodeStep);
      }
    }
  }

  function walk(node: unknown): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      scanSteps(node);
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.steps)) scanSteps(obj.steps);
    if (obj.jobs && typeof obj.jobs === "object") {
      for (const job of Object.values(obj.jobs as Record<string, unknown>)) {
        walk(job);
      }
    }
  }

  walk(doc);
  return out;
}

/**
 * Every setup-node step must set node-version-file: .node-version in its own
 * with: block and must not set node-version: (setup-node prefers the latter).
 */
export function setupNodeVersionDefect(yamlText: string): string | null {
  if (!/actions\/setup-node@/.test(yamlText)) {
    return null;
  }
  const steps = collectSetupNodeSteps(yamlText);
  if (steps.length === 0) {
    return "setup-node must set node-version-file: .node-version";
  }
  for (const step of steps) {
    const w = step.with;
    if (!w || typeof w !== "object" || Array.isArray(w)) {
      return "setup-node must set node-version-file: .node-version";
    }
    if (w["node-version-file"] !== ".node-version") {
      return "setup-node must set node-version-file: .node-version";
    }
    if (Object.prototype.hasOwnProperty.call(w, "node-version")) {
      return "setup-node must not set node-version:";
    }
  }
  return null;
}

type ParsedFrom = {
  /** Image path with registry normalized away when it is Docker Hub library. */
  image: string;
  tag: string | null;
  digest: string | null;
};

/** True when the image reference names the Node official image. */
export function isNodeImageName(image: string): boolean {
  const parts = image.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  if (parts[parts.length - 1] !== "node") return false;
  if (parts.length === 1) return true;
  if (parts.length === 2 && parts[0] === "library") return true;
  if (
    parts.length === 3 &&
    parts[0] === "docker.io" &&
    parts[1] === "library"
  ) {
    return true;
  }
  return false;
}

/**
 * Parse one Dockerfile FROM line: drop --flags and optional AS name; split
 * image into name / tag / digest.
 */
export function parseDockerfileFromLine(line: string): ParsedFrom | null {
  const trimmed = line.trim();
  if (!/^FROM\s+/i.test(trimmed)) return null;
  const tokens = trimmed.replace(/^FROM\s+/i, "").split(/\s+/);
  let i = 0;
  while (i < tokens.length && tokens[i]!.startsWith("--")) i += 1;
  const ref = tokens[i];
  if (!ref) return null;
  i += 1;
  if (i < tokens.length && /^AS$/i.test(tokens[i]!)) {
    // skip stage name
  }

  let digest: string | null = null;
  let nameAndTag = ref;
  const at = ref.indexOf("@");
  if (at >= 0) {
    digest = ref.slice(at + 1);
    nameAndTag = ref.slice(0, at);
  }

  let image = nameAndTag;
  let tag: string | null = null;
  const colon = nameAndTag.lastIndexOf(":");
  if (colon >= 0) {
    const after = nameAndTag.slice(colon + 1);
    // tag, not registry:port — no slash in the tag segment
    if (!after.includes("/")) {
      tag = after;
      image = nameAndTag.slice(0, colon);
    }
  }
  return { image, tag, digest };
}

export function dockerfileNodeFromLines(dockerfile: string): ParsedFrom[] {
  const out: ParsedFrom[] = [];
  for (const line of dockerfile.split("\n")) {
    if (!/^\s*FROM\s+/i.test(line)) continue;
    const parsed = parseDockerfileFromLine(line);
    if (parsed && isNodeImageName(parsed.image)) out.push(parsed);
  }
  return out;
}

/**
 * Every FROM whose image is node must be exactly node:<owner>-alpine.
 * Non-node bases are ignored. Digest form is red. Empty node set is red when
 * this helper is used on a planted node Dockerfile; live scan counts globally.
 */
export function dockerfileNodeFromDefect(
  dockerfile: string,
  ownerXyz: string,
): string | null {
  const expected = `${ownerXyz}-alpine`;
  const nodeFroms = dockerfileNodeFromLines(dockerfile);
  if (nodeFroms.length === 0) {
    return "Dockerfile must have FROM node:<tag>";
  }
  for (const from of nodeFroms) {
    if (from.digest !== null || from.tag !== expected) {
      return `Dockerfile FROM node tag must be ${expected}`;
    }
  }
  return null;
}

export function enginesNodeDefect(
  enginesNode: string | undefined,
  ownerMajor: string,
): string | null {
  const expected = `${ownerMajor}.x`;
  if (enginesNode !== expected) {
    return `engines.node must be ${expected}`;
  }
  return null;
}

export function typesNodeMajorDefect(
  range: string | undefined,
  ownerMajor: string,
): string | null {
  if (range === undefined) {
    return "@types/node must be declared";
  }
  const m = range.match(/^\^?(\d+)\./);
  if (!m) {
    return "@types/node range must start with a major version";
  }
  if (m[1] !== ownerMajor) {
    return `@types/node major must be ${ownerMajor}`;
  }
  return null;
}

function rootDockerfiles(): string[] {
  return readdirSync(ROOT)
    .filter((name) => name.startsWith("Dockerfile"))
    .sort();
}

function workflowsUsingSetupNode(): string[] {
  return workflowYamlFiles().filter((name) => {
    const yaml = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
    return /actions\/setup-node@/.test(yaml);
  });
}

describe("deploy-ponder-svm-ingest-ci-policy", () => {
  it("ponder workflow covers executable inputs and omits svm-ingest", () => {
    const yamlText = readFileSync(PONDER_WF, "utf8");
    const patterns = parseWorkflowPushPaths(yamlText);
    assert.equal(
      patterns.some((p) => p.includes("svm-ingest")),
      false,
    );
    assert.equal(patterns.includes("Dockerfile.svm-ingest"), false);
    assert.equal(workflowPathsCover(patterns, "svm-ingest/main.ts"), false);
    assert.equal(
      workflowPathsCover(patterns, "Dockerfile.svm-ingest"),
      false,
    );
    assert.deepEqual(
      uncoveredWorkflowInputs(patterns, ponderDeployInputs(ROOT)),
      [],
    );
    assert.doesNotMatch(yamlText, /\bdocker (?:compose|run|build|image)\b/);
    assert.doesNotMatch(yamlText, /build svm-ingest/);
    assert.doesNotMatch(yamlText, /continue-on-error/);
  });

  it("ponder deploy job opens SSH only and passes operation through env", () => {
    const yamlText = readFileSync(PONDER_WF, "utf8");
    assert.equal(ponderDeployJobDefect(yamlText), null);
    const scripts = extractDeployRemoteScripts(yamlText);
    assert.equal(scripts.length, 1);
    assert.equal(ponderRemoteScriptDefect(scripts[0]!), null);
  });

  it("ponder host script uses git, docker and builtins only", () => {
    const script = readFileSync(PONDER_HOST_SCRIPT, "utf8");
    assert.ok(bashCommandWords(script).length > 0, "command scan must see commands");
    assert.equal(ponderHostScriptDefect(script), null);
    assert.equal(bashSyntaxDefect(script), null);
  });

  it("constructed: ${{ inputs.operation }} inside the SSH script is red", () => {
    const live = extractDeployRemoteScripts(readFileSync(PONDER_WF, "utf8"))[0]!;
    const planted = live.replace(
      '"$PONDER_OPERATION"',
      '"${{ inputs.operation }}"',
    );
    assert.notEqual(planted, live);
    assert.equal(
      ponderRemoteScriptDefect(planted),
      "deploy remote script must not interpolate a workflow expression",
    );
  });

  it("constructed: docker work in the ponder SSH script is red", () => {
    const live = extractDeployRemoteScripts(readFileSync(PONDER_WF, "utf8"))[0]!;
    const planted = live.replace(
      PONDER_HOST_EXEC,
      `docker compose build ponder\n${PONDER_HOST_EXEC}`,
    );
    assert.equal(
      ponderRemoteScriptDefect(planted),
      "ponder remote script must be lock, fetch, checkout, exec scripts/ponder-deploy.sh",
    );
  });

  it("constructed: a Node or install step in the deploy job is red", () => {
    const live = readFileSync(PONDER_WF, "utf8");
    const withInstall = live.replace(
      "      - name: Deploy Ponder to VPS",
      "      - name: Install\n        run: pnpm install --frozen-lockfile\n\n      - name: Deploy Ponder to VPS",
    );
    assert.equal(
      ponderDeployJobDefect(withInstall),
      "deploy job must not run node, pnpm or corepack",
    );
    const withoutEnv = live.replace(
      "PONDER_OPERATION: ${{ inputs.operation || 'deploy' }}",
      "PONDER_OPERATION: deploy",
    );
    assert.equal(
      ponderDeployJobDefect(withoutEnv),
      "SSH step must pass PONDER_OPERATION through env",
    );
  });

  it("constructed: docker compose build ponder, host python3 or a host scripts mount is red", () => {
    const live = readFileSync(PONDER_HOST_SCRIPT, "utf8");
    const anchor = "step --begin";
    assert.ok(live.includes(anchor));
    const plant = (line: string) => live.replace(anchor, `${line}\n${anchor}`);
    assert.equal(
      ponderHostScriptDefect(plant("docker compose build ponder")),
      "ponder host script must not run docker compose build",
    );
    assert.equal(
      ponderHostScriptDefect(plant(`python3 -c "import json"`)),
      "ponder host script runs python3",
    );
    assert.equal(
      ponderHostScriptDefect(
        plant("docker run --rm -v /opt/kargain/scripts:/app/scripts:ro x"),
      ),
      "ponder host script must not mount host scripts",
    );
    assert.equal(
      ponderHostScriptDefect(plant("node --import tsx scripts/x.ts")),
      "ponder host script runs node",
    );
    assert.equal(
      ponderHostScriptDefect(plant("docker image prune -f")),
      "ponder host script prunes images without the repository label",
    );
  });

  it("live deploy workflows enumerate a non-empty set with ADR 0010 serialization", () => {
    const files = listDeployWorkflowFiles();
    assert.ok(files.length > 0, "deploy workflow set must be non-empty");
    for (const name of files) {
      const yamlText = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
      const group = EXPECTED_CONCURRENCY_GROUP[name as keyof typeof EXPECTED_CONCURRENCY_GROUP];
      const isPonder = name === "deploy-ponder.yml";
      assert.equal(deployConcurrencyDefect(yamlText, group), null, name);
      assert.equal(
        deploySshCommandTimeoutDefect(yamlText, isPonder ? "45m" : "30m"),
        null,
        name,
      );
      const scripts = extractDeployRemoteScripts(yamlText);
      assert.ok(scripts.length > 0, `${name} must expose a remote script`);
      for (const script of scripts) {
        assert.equal(deployScriptPipefailDefect(script), null, name);
        assert.equal(deployScriptLockDefect(script), null, name);
        assert.equal(deployScriptGitPullDefect(script), null, name);
        assert.equal(bashSyntaxDefect(script), null, name);
        if (isPonder) continue;
        assert.equal(
          deployScriptEvidenceDefect(script, { service: "svm-ingest" }),
          null,
          name,
        );
        assert.equal(
          deployScriptEvidenceSourcesDefect(script, "svm-ingest"),
          null,
          name,
        );
        assert.equal(
          deployScriptPreflightAdjacencyDefect(script, "svm-ingest"),
          null,
          name,
        );
        assert.equal(deployScriptPreflightRefusalDefect(script), null, name);
        assert.equal(deployScriptScriptsMountDefect(script), null, name);
      }
    }
  });

  it("constructed: deploy job without its per-service concurrency group is red", () => {
    const planted = `
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps: []
`;
    assert.equal(
      deployConcurrencyDefect(planted, "deploy-ponder"),
      "deploy job lacks concurrency group deploy-ponder",
    );
  });

  it("constructed: deploy script without the lock is red", () => {
    const planted = `set -euo pipefail
git checkout --force "$DEPLOY_SHA"
`;
    assert.equal(
      deployScriptLockDefect(planted),
      "deploy script lacks .deploy.lock flock",
    );
  });

  it("constructed: lock after git fetch is red", () => {
    const planted = `set -euo pipefail
cd /opt/kargain
git fetch "\${{ github.server_url }}/\${{ github.repository }}.git" master
exec 9>.deploy.lock
if ! flock -w 900 9; then
  echo "deploy_lock_not_acquired: waited 900s for .deploy.lock"
  exit 1
fi
`;
    assert.equal(
      deployScriptLockDefect(planted),
      "deploy script acquires lock after git or docker",
    );
  });

  it("constructed: git inside command substitution before the lock is red", () => {
    const planted = `set -euo pipefail
cd /opt/kargain
X=$(git rev-parse HEAD)
exec 9>.deploy.lock
if ! flock -w 900 9; then
  echo "deploy_lock_not_acquired: waited 900s for .deploy.lock"
  exit 1
fi
`;
    assert.equal(
      deployScriptLockDefect(planted),
      "deploy script acquires lock after git or docker",
    );
  });

  it("constructed: lock present only in a comment is red", () => {
    const planted = `set -euo pipefail
cd /opt/kargain
# exec 9>.deploy.lock
# if ! flock -w 900 9; then
#   echo "deploy_lock_not_acquired: waited 900s for .deploy.lock"
#   exit 1
# fi
git fetch "\${{ github.server_url }}/\${{ github.repository }}.git" master
`;
    assert.equal(
      deployScriptLockDefect(planted),
      "deploy script lacks .deploy.lock flock",
    );
  });

  it("constructed: deploy script using git pull is red", () => {
    const planted = `set -euo pipefail
git pull https://github.com/kargain-com/kargain.git master
`;
    assert.equal(
      deployScriptGitPullDefect(planted),
      "deploy script must not use git pull",
    );
  });

  it("constructed: deploy script without set -euo pipefail as first statement is red", () => {
    const planted = `cd /opt/kargain
exec 9>.deploy.lock
if ! flock -w 900 9; then
  echo "deploy_lock_not_acquired: waited 900s for .deploy.lock"
  exit 1
fi
`;
    assert.equal(
      deployScriptPipefailDefect(planted),
      "deploy script lacks set -euo pipefail as first statement",
    );
  });

  it("constructed: set -euo pipefail only in another step is red for the remote script", () => {
    const plantedYaml = `
jobs:
  deploy:
    steps:
      - name: Require master
        run: set -euo pipefail
      - name: Deploy
        uses: appleboy/ssh-action@029f5b4aeeeb58fdfe1410a5d17f967dacf36262
        with:
          command_timeout: 30m
          script: |
            cd /opt/kargain
            exec 9>.deploy.lock
            if ! flock -w 900 9; then
              echo "deploy_lock_not_acquired: waited 900s for .deploy.lock"
              exit 1
            fi
`;
    const scripts = extractDeployRemoteScripts(plantedYaml);
    assert.equal(scripts.length, 1);
    assert.equal(
      deployScriptPipefailDefect(scripts[0]!),
      "deploy script lacks set -euo pipefail as first statement",
    );
  });

  it("constructed: deploy without evidence lines is red", () => {
    const planted = `set -euo pipefail
exec 9>.deploy.lock
flock -w 900 9
`;
    assert.equal(
      deployScriptEvidenceDefect(planted, {
        service: "svm-ingest",
      }),
      "deploy script lacks deploy_evidence outcome=recreated",
    );
  });

  it("constructed: ready=… ok instead of ready=<service> status=<code> is red", () => {
    const planted = `set -euo pipefail
echo "deploy_evidence outcome=recreated"
echo "deploy_evidence ready=svm-ingest ok"
echo "deploy_evidence preflight=ok"
`;
    assert.equal(
      deployScriptEvidenceDefect(planted, {
        service: "svm-ingest",
      }),
      "deploy evidence must use ready=<service> status=<code> not ready=… ok",
    );
  });

  it("constructed: deploy without preflight=ok evidence is red", () => {
    const planted = `set -euo pipefail
echo "deploy_evidence outcome=recreated"
echo "deploy_evidence ready=svm-ingest status=$READY_STATUS"
`;
    assert.equal(
      deployScriptEvidenceDefect(planted, {
        service: "svm-ingest",
      }),
      "deploy script lacks deploy_evidence preflight=ok",
    );
  });

  it("constructed: deploy script with up before preflight is red", () => {
    const planted = `set -euo pipefail
docker compose build svm-ingest
docker compose up -d --force-recreate svm-ingest
docker compose run --rm --no-deps --entrypoint node svm-ingest --import tsx scripts/svm-ingest-deploy-preflight.ts
`;
    assert.equal(
      deployScriptPreflightAdjacencyDefect(planted, "svm-ingest"),
      "deploy script must run preflight between build and up for svm-ingest",
    );
  });

  it("constructed: deploy script without refusal evidence line is red", () => {
    const planted = `set -euo pipefail
docker compose build svm-ingest
if ! docker compose run --rm --no-deps --entrypoint node svm-ingest --import tsx scripts/svm-ingest-deploy-preflight.ts; then
  exit 1
fi
docker compose up -d --force-recreate svm-ingest
echo "deploy_evidence preflight=ok"
`;
    assert.equal(
      deployScriptPreflightRefusalDefect(planted),
      "deploy script lacks deploy_evidence outcome=refused",
    );
  });

  it("constructed: preflight refusal branch without exit 1 is red", () => {
    const planted = `set -euo pipefail
docker compose build svm-ingest
if ! docker compose run --rm --no-deps --entrypoint node svm-ingest --import tsx scripts/svm-ingest-deploy-preflight.ts; then
  echo "deploy_evidence outcome=refused"
fi
docker compose up -d --force-recreate svm-ingest
echo "deploy_evidence preflight=ok"
`;
    assert.equal(
      deployScriptPreflightRefusalDefect(planted),
      "deploy script preflight refusal branch must exit 1 before up",
    );
  });

  it("constructed: evidence commit echoes DEPLOY_SHA is red", () => {
    const planted = `set -euo pipefail
DEPLOYED_COMMIT=$(git rev-parse HEAD)
NODE_VER=$(docker compose exec -T svm-ingest node --version)
echo "deploy_evidence outcome=recreated"
echo "deploy_evidence commit=$DEPLOY_SHA"
echo "deploy_evidence node=$NODE_VER"
echo "deploy_evidence ready=svm-ingest status=$READY_STATUS"
`;
    assert.equal(
      deployScriptEvidenceSourcesDefect(planted, "svm-ingest"),
      "deploy evidence commit must come from git rev-parse HEAD",
    );
  });

  it("constructed: evidence node from docker run instead of compose exec is red", () => {
    const planted = `set -euo pipefail
DEPLOYED_COMMIT=$(git rev-parse HEAD)
NODE_VER=$(docker run --rm --entrypoint node "$IMAGE_ID" --version)
echo "deploy_evidence outcome=recreated"
echo "deploy_evidence commit=$DEPLOYED_COMMIT"
echo "deploy_evidence node=$NODE_VER"
echo "deploy_evidence ready=svm-ingest status=$READY_STATUS"
`;
    assert.equal(
      deployScriptEvidenceSourcesDefect(planted, "svm-ingest"),
      "deploy evidence node must come from docker compose exec -T svm-ingest",
    );
  });

  it("constructed: probe without host scripts mount is red", () => {
    const planted = `set -euo pipefail
READY_STATUS=$(docker run --rm --network host \\
  --entrypoint node "$IMAGE_ID" \\
  --import tsx /app/scripts/svm-ingest-ready-probe.ts)
`;
    assert.equal(
      deployScriptScriptsMountDefect(planted),
      "deploy probe invocations must mount host scripts over /app/scripts",
    );
  });

  it("constructed: command_timeout on a different step is red", () => {
    const planted = `
jobs:
  deploy:
    steps:
      - name: Other
        run: echo hi
        with:
          command_timeout: 30m
      - name: Deploy
        uses: appleboy/ssh-action@029f5b4aeeeb58fdfe1410a5d17f967dacf36262
        with:
          host: example
          script: |
            set -euo pipefail
`;
    assert.equal(
      deploySshCommandTimeoutDefect(planted, "30m"),
      "deploy SSH step lacks command_timeout: 30m",
    );
  });

  it("constructed: missing command_timeout on SSH step is red", () => {
    const planted = `
jobs:
  deploy:
    steps:
      - name: Deploy
        uses: appleboy/ssh-action@029f5b4aeeeb58fdfe1410a5d17f967dacf36262
        with:
          host: example
          script: |
            set -euo pipefail
`;
    assert.equal(
      deploySshCommandTimeoutDefect(planted, "30m"),
      "deploy SSH step lacks command_timeout: 30m",
    );
  });

  it("constructed: remote script that fails bash -n is red", () => {
    const planted = "if then fi\n";
    const defect = bashSyntaxDefect(planted);
    assert.ok(defect, "planted script must fail bash -n");
    assert.match(defect!, /^deploy remote script fails bash -n:/);
  });

  it("svm-ingest workflow exists and never builds or restarts ponder", () => {
    const yamlText = readFileSync(SVM_WF, "utf8");
    const patterns = parseWorkflowPushPaths(yamlText);
    assert.ok(patterns.includes("svm-ingest/**"));
    assert.ok(patterns.includes("lib/svm/**"));
    assert.equal(
      patterns.some((p) => p.includes("src/svm-ingest")),
      false,
    );
    assert.equal(
      patterns.some((p) => /src\/lib\/svm-(?:raw|projection)-writer/.test(p)),
      false,
    );
    assert.ok(patterns.includes("Dockerfile.svm-ingest"));
    assert.deepEqual(
      uncoveredWorkflowInputs(patterns, svmIngestDeployInputs(ROOT)),
      [],
    );
    assert.match(yamlText, /workflow_dispatch:/);
    assert.match(yamlText, /docker compose build svm-ingest/);
    assert.match(
      yamlText,
      /docker compose up -d --force-recreate svm-ingest metadata-capture/,
    );
    assert.doesNotMatch(yamlText, /build ponder/);
    assert.doesNotMatch(yamlText, /up -d ponder/);
    assert.doesNotMatch(yamlText, /up -d --force-recreate ponder/);
  });

  it("Dockerfiles pin corepack pnpm@10.6.5 matching packageManager", () => {
    assert.equal(PKG.packageManager, "pnpm@10.6.5");
    for (const name of ["Dockerfile.svm-ingest", "Dockerfile.ponder"] as const) {
      const df = readFileSync(join(ROOT, name), "utf8");
      assert.match(df, /corepack enable/);
      assert.match(df, /corepack prepare pnpm@10\.6\.5 --activate/);
      assert.doesNotMatch(df, /npm install -g pnpm/);
    }
  });

  it(".node-version is exact x.y.z", () => {
    const raw = readFileSync(NODE_VERSION_FILE, "utf8");
    assert.equal(nodeVersionOwnerDefect(raw), null);
  });

  it("setup-node workflows use node-version-file and omit node-version", () => {
    const names = workflowsUsingSetupNode();
    assert.ok(names.length > 0, "at least one workflow must use setup-node");
    for (const name of names) {
      const text = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
      assert.equal(
        setupNodeVersionDefect(text),
        null,
        `${name} must pin Node via .node-version`,
      );
      assert.ok(
        collectSetupNodeSteps(text).length > 0,
        `${name} must expose at least one setup-node step to the per-step scan`,
      );
    }
  });

  it("root Dockerfiles pin every node FROM to node:<owner>-alpine", () => {
    const owner = readNodeVersionOwner();
    const names = rootDockerfiles();
    assert.ok(names.length > 0, "at least one root Dockerfile* must exist");
    let nodeFromCount = 0;
    for (const name of names) {
      const df = readFileSync(join(ROOT, name), "utf8");
      const nodeFroms = dockerfileNodeFromLines(df);
      nodeFromCount += nodeFroms.length;
      if (nodeFroms.length === 0) {
        // Non-node bases (e.g. Dockerfile.strfry on alpine) stay allowed.
        continue;
      }
      assert.equal(
        dockerfileNodeFromDefect(df, owner),
        null,
        `${name} must match .node-version on every node FROM`,
      );
    }
    assert.ok(
      nodeFromCount > 0,
      "at least one root Dockerfile FROM must use the node image",
    );
  });

  it("engines.node major matches .node-version", () => {
    const owner = readNodeVersionOwner();
    const major = owner.split(".")[0]!;
    assert.equal(enginesNodeDefect(PKG.engines?.node, major), null);
  });

  it("@types/node major matches .node-version", () => {
    const owner = readNodeVersionOwner();
    const major = owner.split(".")[0]!;
    assert.equal(
      typesNodeMajorDefect(PKG.devDependencies?.["@types/node"], major),
      null,
    );
  });

  it("constructed: Dockerfile FROM node:20-alpine is red", () => {
    const owner = readNodeVersionOwner();
    assert.equal(
      dockerfileNodeFromDefect("FROM node:20-alpine\n", owner),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: Dockerfile floating FROM node:<major>-alpine is red", () => {
    const owner = readNodeVersionOwner();
    const major = owner.split(".")[0]!;
    assert.equal(
      dockerfileNodeFromDefect(`FROM node:${major}-alpine\n`, owner),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: Dockerfile FROM --platform node:20-alpine is red", () => {
    const owner = readNodeVersionOwner();
    assert.equal(
      dockerfileNodeFromDefect(
        "FROM --platform=linux/amd64 node:20-alpine\n",
        owner,
      ),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: Dockerfile FROM docker.io/library/node:20-alpine is red", () => {
    const owner = readNodeVersionOwner();
    assert.equal(
      dockerfileNodeFromDefect(
        "FROM docker.io/library/node:20-alpine\n",
        owner,
      ),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: Dockerfile FROM node@sha256 digest is red", () => {
    const owner = readNodeVersionOwner();
    const digest =
      "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert.equal(
      dockerfileNodeFromDefect(`FROM node@${digest}\n`, owner),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: Dockerfile second stage FROM node:20-alpine is red", () => {
    const owner = readNodeVersionOwner();
    const planted = `FROM node:${owner}-alpine AS build\nFROM node:20-alpine AS run\n`;
    assert.equal(
      dockerfileNodeFromDefect(planted, owner),
      `Dockerfile FROM node tag must be ${owner}-alpine`,
    );
  });

  it("constructed: workflow with literal node-version is red", () => {
    const planted = `
jobs:
  gates:
    steps:
      - name: Setup Node
        uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0
        with:
          node-version: "22"
          package-manager-cache: false
`;
    assert.equal(
      setupNodeVersionDefect(planted),
      "setup-node must set node-version-file: .node-version",
    );
  });

  it("constructed: setup-node with both version keys is red", () => {
    const planted = `
jobs:
  gates:
    steps:
      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0
        with:
          node-version-file: .node-version
          node-version: "22"
`;
    assert.equal(
      setupNodeVersionDefect(planted),
      "setup-node must not set node-version:",
    );
  });

  it("constructed: second setup-node step without with: is red", () => {
    const planted = `
jobs:
  gates:
    steps:
      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0
        with:
          node-version-file: .node-version
      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0
`;
    assert.equal(
      setupNodeVersionDefect(planted),
      "setup-node must set node-version-file: .node-version",
    );
  });

  it("constructed: engines.node with a different major is red", () => {
    const owner = readNodeVersionOwner();
    const major = owner.split(".")[0]!;
    const wrong = major === "20" ? "22.x" : "20.x";
    assert.equal(
      enginesNodeDefect(wrong, major),
      `engines.node must be ${major}.x`,
    );
  });

  it("constructed: @types/node with a different major is red", () => {
    const owner = readNodeVersionOwner();
    const major = owner.split(".")[0]!;
    const wrong = major === "20" ? "^22.14.1" : "^20.14.1";
    assert.equal(
      typesNodeMajorDefect(wrong, major),
      `@types/node major must be ${major}`,
    );
  });

  it("constructed: .node-version of major-only is red", () => {
    assert.equal(
      nodeVersionOwnerDefect("24\n"),
      "node-version owner must be exact x.y.z",
    );
  });

  it("ci.yml exists, triggers on push to master, runs compile through build", () => {
    const yaml = readFileSync(CI_WF, "utf8");
    assert.match(yaml, /name:\s*CI/);
    assert.match(
      yaml,
      /push:\s*\n\s*branches:\s*(?:\[master\]|\n\s*-\s*master)/,
    );
    assert.match(
      yaml,
      /pull_request:\s*\n\s*branches:\s*(?:\[master\]|\n\s*-\s*master)/,
    );
    assert.match(yaml, /workflow_call:/);
    assert.match(yaml, /pnpm compile/);
    assert.match(yaml, /pnpm typecheck/);
    assert.match(yaml, /pnpm lint/);
    assert.deepEqual(
      missingCiYamlGateSteps(yaml),
      [],
      `ci.yml missing CI_GATE_SCRIPTS steps: ${missingCiYamlGateSteps(yaml).join(", ")}`,
    );
    assert.match(yaml, /pnpm build/);
    // Order: lint → first CI gate → … → last CI gate → build.
    const lintIdx = yaml.search(/^\s*run:\s*pnpm\s+lint\s*$/m);
    const firstGate = CI_GATE_SCRIPTS[0]!;
    const lastGate = CI_GATE_SCRIPTS[CI_GATE_SCRIPTS.length - 1]!;
    const firstGateIdx = yaml.search(
      new RegExp(
        `^\\s*run:\\s*pnpm\\s+${firstGate.replace(":", "\\:")}\\s*$`,
        "m",
      ),
    );
    const lastGateIdx = yaml.search(
      new RegExp(
        `^\\s*run:\\s*pnpm\\s+${lastGate.replace(":", "\\:")}\\s*$`,
        "m",
      ),
    );
    const buildIdx = yaml.search(/^\s*run:\s*pnpm\s+build\s*$/m);
    assert.ok(lintIdx >= 0 && firstGateIdx > lintIdx, "CI gates after lint");
    assert.ok(lastGateIdx > firstGateIdx, "CI gates ordered");
    assert.ok(buildIdx > lastGateIdx, "build after CI gates");
    assert.doesNotMatch(yaml, /appleboy\/ssh-action/);
    // secrets locality: sole owner test/deploy-vps-secret-policy.test.ts
    // Per-caller group — shared ci-${{ github.ref }} dropped Deploy svm-ingest runs.
    assert.match(yaml, /group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
    assert.doesNotMatch(yaml, /group:\s*ci-\$\{\{/);
    assert.match(
      yaml,
      /cancel-in-progress:\s*\$\{\{\s*github\.ref\s*!=\s*'refs\/heads\/master'\s*\}\}/,
    );
  });

  it("constructed: shared ci-ref concurrency group is red", () => {
    const planted = `
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: false
`;
    assert.match(planted, /group:\s*ci-\$\{\{/);
    const live = readFileSync(CI_WF, "utf8");
    assert.doesNotMatch(live, /group:\s*ci-\$\{\{/);
    assert.match(
      live,
      /group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/,
    );
  });

  it("ci.yml Install installs svm/lab for typecheck paths", () => {
    const yaml = readFileSync(CI_WF, "utf8");
    assert.match(
      yaml,
      /pnpm install:svm-lab/,
      "CI must call install:svm-lab so svm/tsconfig can resolve @solana/spl-token",
    );
    assert.doesNotMatch(
      yaml,
      /pnpm --dir svm\/lab install --frozen-lockfile/,
      "CI must not inline the lab install; package.json install:svm-lab is the owner",
    );
    // Pin expectation: mutable tags replaced by full commit SHAs (issue #17).
    assert.match(yaml, /actions\/checkout@[0-9a-f]{40}/);
    assert.match(yaml, /actions\/setup-node@[0-9a-f]{40}/);
  });

  it("ci.yml always-on and affected-areas checkouts are deep; toolchain jobs are shallow", () => {
    const yamlText = readFileSync(CI_WF, "utf8");
    for (const jobId of ["affected-areas", "always-on"] as const) {
      const body = extractCiJobYaml(yamlText, jobId);
      assert.ok(body, `${jobId} job missing`);
      assert.match(
        body!,
        /fetch-depth:\s*0/,
        `${jobId} checkout must use fetch-depth: 0`,
      );
    }
    for (const jobId of ["e2e", "svm", "svm-ingest"] as const) {
      const body = extractCiJobYaml(yamlText, jobId);
      assert.ok(body, `${jobId} job missing`);
      assert.doesNotMatch(
        body!,
        /fetch-depth:\s*0/,
        `${jobId} must not require full history`,
      );
    }
    assert.match(
      yamlText,
      /git fetch --no-tags origin master:refs\/remotes\/origin\/master/,
      "CI must fetch origin/master (local-shaped tooling / inspect; Actions append-only uses push/PR)",
    );
  });

  it("constructed: shallow always-on checkout is red vs live deep checkout", () => {
    const live = readFileSync(CI_WF, "utf8");
    const alwaysOn = extractCiJobYaml(live, "always-on");
    assert.ok(alwaysOn);
    assert.match(alwaysOn!, /fetch-depth:\s*0/);
    const planted = alwaysOn!.replace(/fetch-depth:\s*0\n?/, "");
    assert.doesNotMatch(planted, /fetch-depth:\s*0/);
  });

  it("ci.yml toolchain jobs exclude docs area before first gate; plants red", () => {
    const live = readFileSync(CI_WF, "utf8");
    assert.deepEqual(
      findToolchainDocsExcludeStepHoles(live),
      [],
      `docs exclude step holes: ${JSON.stringify(findToolchainDocsExcludeStepHoles(live))}`,
    );
    // Patterns derive from AREA_GATE_MAP.docs.paths — never empty, always include-all first.
    const patterns = docsAreaSparseCheckoutPatterns();
    assert.equal(patterns[0], "**");
    assert.ok(patterns.some((p) => p === "!/docs" || p.startsWith("!/docs/")));
    assert.ok(patterns.includes("!/AGENTS.md"));

    // Missing exclude step → red.
    const missingPlant = live.replace(
      new RegExp(
        String.raw`\n\s+- name: Exclude docs area from checkout\n\s+run: node --import tsx ${CI_EXCLUDE_DOCS_AREA_SCRIPT.replace(/\./g, "\\.")}\n`,
        "g",
      ),
      "\n",
    );
    const missingHoles = findToolchainDocsExcludeStepHoles(missingPlant);
    assert.ok(
      missingHoles.some((h) => h.kind === "missing_step"),
      `expected missing_step; got ${JSON.stringify(missingHoles)}`,
    );

    // Disabled step (script only in a comment) → missing_step red.
    const disabledPlant = live.replace(
      new RegExp(
        String.raw`run: node --import tsx ${CI_EXCLUDE_DOCS_AREA_SCRIPT.replace(/\./g, "\\.")}`,
        "g",
      ),
      `run: 'true' # node --import tsx ${CI_EXCLUDE_DOCS_AREA_SCRIPT}`,
    );
    assert.ok(
      disabledPlant.includes(
        `run: 'true' # node --import tsx ${CI_EXCLUDE_DOCS_AREA_SCRIPT}`,
      ),
    );
    const disabledHoles = findToolchainDocsExcludeStepHoles(disabledPlant);
    assert.ok(
      disabledHoles.some((h) => h.kind === "missing_step"),
      `expected missing_step for commented-only run; got ${JSON.stringify(disabledHoles)}`,
    );

    // Exclude step after first gate → red (e2e: move past compile).
    const e2eBody = extractCiJobYaml(live, "e2e");
    assert.ok(e2eBody);
    const excludeBlock =
      `      - name: Exclude docs area from checkout\n` +
      `        run: node --import tsx ${CI_EXCLUDE_DOCS_AREA_SCRIPT}\n`;
    assert.ok(
      e2eBody!.includes(excludeBlock.trimStart()) ||
        e2eBody!.includes(CI_EXCLUDE_DOCS_AREA_SCRIPT),
    );
    const withoutExclude = e2eBody!.replace(
      /\n\s+- name: Exclude docs area from checkout\n\s+run: node --import tsx scripts\/ci-exclude-docs-area\.ts\n/,
      "\n",
    );
    const afterGateBody = withoutExclude.replace(
      /(\n\s+- name: Compile Hardhat artifacts\n\s+run: pnpm compile\n)/,
      `$1\n${excludeBlock}`,
    );
    assert.ok(
      afterGateBody.search(
        new RegExp(
          String.raw`^\s*run:\s*node\s+--import\s+tsx\s+${CI_EXCLUDE_DOCS_AREA_SCRIPT.replace(/\./g, "\\.")}\s*$`,
          "m",
        ),
      ) >
        afterGateBody.search(/run:\s*pnpm\s+compile/),
      "plant must place exclude after compile",
    );
    const afterGateYaml = live.replace(e2eBody!, afterGateBody);
    const afterHoles = findToolchainDocsExcludeStepHoles(afterGateYaml);
    assert.ok(
      afterHoles.some(
        (h) => h.kind === "step_after_gate" && h.jobId === "e2e",
      ),
      `expected step_after_gate for e2e; got ${JSON.stringify(afterHoles)}`,
    );
  });

  it("ci-exclude-docs-area: temp repo clean drops docs; dirty refuses and keeps edit", () => {
    const repo = mkdtempSync(join(tmpdir(), "kargain-docs-exclude-"));
    const git = (args: string[]) => {
      const r = spawnSync("git", args, {
        cwd: repo,
        encoding: "utf8",
      });
      assert.equal(
        r.status,
        0,
        `git ${args.join(" ")}: ${r.stderr || r.stdout}`,
      );
      return r.stdout ?? "";
    };
    try {
      git(["init"]);
      git(["config", "user.email", "docs-exclude@test"]);
      git(["config", "user.name", "docs-exclude"]);
      mkdirSync(join(repo, "docs"), { recursive: true });
      mkdirSync(join(repo, "svm"), { recursive: true });
      writeFileSync(join(repo, "docs", "SPEC.md"), "spec\n");
      writeFileSync(join(repo, "README.md"), "root readme\n");
      writeFileSync(join(repo, "AGENTS.md"), "agents\n");
      writeFileSync(join(repo, "svm", "README.md"), "nested readme\n");
      writeFileSync(join(repo, "next.config.ts"), "export default {};\n");
      git(["add", "-A"]);
      git(["commit", "-m", "init"]);

      // Dirty tree: refuse before touch; edit kept; sparse-checkout unchanged.
      writeFileSync(join(repo, "next.config.ts"), "export default { dirty: true };\n");
      const sparseBefore = existsSync(join(repo, ".git", "info", "sparse-checkout"));
      assert.throws(
        () => excludeDocsAreaFromCheckout(repo),
        /docs-area exclude refuses a dirty tree/,
      );
      assert.equal(
        readFileSync(join(repo, "next.config.ts"), "utf8"),
        "export default { dirty: true };\n",
      );
      assert.equal(
        existsSync(join(repo, ".git", "info", "sparse-checkout")),
        sparseBefore,
      );
      assert.ok(existsSync(join(repo, "docs", "SPEC.md")));

      // Clean tree: drop docs area; keep nested README; porcelain empty.
      git(["checkout", "--", "next.config.ts"]);
      assert.equal(git(["status", "--porcelain"]).trim(), "");
      excludeDocsAreaFromCheckout(repo);
      assert.equal(git(["status", "--porcelain"]).trim(), "");
      assert.equal(existsSync(join(repo, "docs", "SPEC.md")), false);
      assert.equal(existsSync(join(repo, "README.md")), false);
      assert.equal(existsSync(join(repo, "AGENTS.md")), false);
      assert.ok(existsSync(join(repo, "svm", "README.md")));
      assert.ok(existsSync(join(repo, "next.config.ts")));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("ci.yml matches CI_JOBS job-by-job; gates aggregator needs + if: always()", () => {
    const yamlText = readFileSync(CI_WF, "utf8");
    assert.deepEqual(
      findCiYamlJobMismatches(yamlText),
      [],
      `ci.yml job mismatches: ${JSON.stringify(findCiYamlJobMismatches(yamlText))}`,
    );
  });

  it("constructed: gate moved to wrong job / wrong if / bad aggregator is red", () => {
    const live = readFileSync(CI_WF, "utf8");
    assert.deepEqual(findCiYamlJobMismatches(live), []);

    const moved = live.replace(
      /^(\s*- name: test:e2e\n\s*run: pnpm test:e2e\n)/m,
      "",
    );
    // Plant test:e2e under svm-ingest job body by appending before its last blank.
    const plantedWrongJob = moved.replace(
      /( {2}svm-ingest:[\s\S]*?run: pnpm test:svm-ingest\n)/,
      "$1\n      - name: test:e2e\n        run: pnpm test:e2e\n",
    );
    assert.ok(
      findCiYamlJobMismatches(plantedWrongJob).some(
        (h) => h.kind === "gate_order" && h.jobId === "e2e",
      ),
      "gate moved out of e2e must be gate_order red",
    );

    const wrongIf = live.replace(
      "if: needs.affected-areas.outputs.run_e2e == 'true'",
      "if: needs.affected-areas.outputs.run_svm == 'true'",
    );
    assert.ok(
      findCiYamlJobMismatches(wrongIf).some(
        (h) => h.kind === "wrong_if" && h.jobId === "e2e",
      ),
      "wrong if: must be red",
    );

    const missingNeeds = live.replace(
      /needs: \[affected-areas, always-on, e2e, svm, svm-ingest\]/,
      "needs: [affected-areas, always-on, e2e, svm]",
    );
    assert.ok(
      findCiYamlJobMismatches(missingNeeds).some((h) => h.kind === "gates_needs"),
      "aggregator missing needs entry must be red",
    );

    const noAlways = live.replace(
      / {2}gates:\n\s*needs:.*\n\s*if: always\(\)/,
      "  gates:\n    needs: [affected-areas, always-on, e2e, svm, svm-ingest]\n    if: success()",
    );
    assert.ok(
      findCiYamlJobMismatches(noAlways).some(
        (h) => h.kind === "gates_missing_always",
      ),
      "aggregator without if: always() must be red",
    );

    const absentJob = live.replace(/^ {2}e2e:[\s\S]*?(?=^ {2}svm:)/m, "");
    assert.ok(
      findCiYamlJobMismatches(absentJob).some(
        (h) => h.kind === "missing_job" && h.jobId === "e2e",
      ),
      "absent job must be red (no fallback)",
    );

    const dualJob = live.replace(
      /( {2}e2e:[\s\S]*?run: pnpm test:e2e\n)/,
      "$1\n      - name: test:svm\n        run: pnpm test:svm\n",
    );
    assert.ok(
      findCiYamlJobMismatches(dualJob).some(
        (h) => h.kind === "gate_order" && h.jobId === "e2e",
      ),
      "same gate (test:svm) in a second job must be gate_order red",
    );
  });

  it("ci.yml has no workflow_dispatch (dispatch reaches CI via workflow_call)", () => {
    const yamlText = readFileSync(CI_WF, "utf8");
    // Only top-level `on:` may be checked — deploy workflows are separate files.
    const onBlock = yamlText.match(/^on:\n([\s\S]*?)\n\n/)?.[1] ?? "";
    assert.doesNotMatch(onBlock, /workflow_dispatch:/);
  });

  it("ci.yml Agave cache has no restore-keys fallback", () => {
    const yamlText = readFileSync(CI_WF, "utf8");
    const svmBody = extractCiJobYaml(yamlText, "svm");
    assert.ok(svmBody);
    assert.doesNotMatch(svmBody!, /restore-keys:/);
  });

  it("constructed: CI Install without svm/lab is red", () => {
    const planted = `
jobs:
  gates:
    steps:
      - name: Install
        run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
`;
    assert.doesNotMatch(planted, /pnpm install:svm-lab/);
    // Live policy: absence of install:svm-lab is the defect.
    const live = readFileSync(CI_WF, "utf8");
    assert.match(live, /pnpm install:svm-lab/);
    assert.notEqual(
      /pnpm install:svm-lab/.test(planted),
      /pnpm install:svm-lab/.test(live),
    );
  });

  it("package.json defines test:ci as the derived runner", () => {
    assert.equal(
      PKG.scripts["test:ci"],
      "node --import tsx scripts/run-test-ci.ts",
    );
  });

  it("constructed: omitting a CI_GATE_SCRIPTS step is red", () => {
    const live = readFileSync(CI_WF, "utf8");
    assert.deepEqual(missingCiYamlGateSteps(live), []);
    const planted = live.replace(
      /^\s*- name: test:unit\n\s*run: pnpm test:unit\n/m,
      "",
    );
    assert.ok(
      missingCiYamlGateSteps(planted).includes("test:unit"),
      "planted yaml without test:unit must fail missingCiYamlGateSteps",
    );
  });

  it("toolchain-job gates are not always-on CI_GATE_SCRIPTS members; CI_JOBS has no overlaps", () => {
    for (const gate of TOOLCHAIN_JOB_GATES) {
      assert.equal(
        (CI_GATE_SCRIPTS as readonly string[]).includes(gate),
        false,
        `${gate} must not be an always-on CI_GATE_SCRIPTS member`,
      );
      assert.ok(PKG.scripts[gate], `${gate} must exist in package.json scripts`);
    }
    assert.deepEqual(findCiJobOverlapHoles(), []);
    const yaml = readFileSync(CI_WF, "utf8");
    assert.deepEqual(missingCiYamlJobs(yaml), []);
    assert.deepEqual(findCiYamlJobMismatches(yaml), []);
    assert.ok(/^\s{2}gates:\s*$/m.test(yaml), "aggregator job `gates` required");
    assert.ok(CI_JOBS.some((j) => j.id === "always-on"));
    for (const job of CI_JOBS) {
      if (job.area == null) {
        assert.equal(job.runFlag, null);
      } else {
        assert.ok(job.runFlag, `${job.id} must declare runFlag`);
      }
    }
  });

  it("both deploy workflows place SSH under the deploy job", () => {
    // gates uses ci.yml, needs: gates, and deploy.if: sole owner
    // test/deploy-vps-secret-policy.test.ts (YAML parse).
    for (const [label, path] of [
      ["ponder", PONDER_WF],
      ["svm-ingest", SVM_WF],
    ] as const) {
      const yaml = readFileSync(path, "utf8");
      const deployIdx = yaml.indexOf("\n  deploy:");
      const sshIdx = yaml.indexOf("appleboy/ssh-action");
      assert.ok(deployIdx >= 0, `${label}: deploy job missing`);
      assert.ok(sshIdx > deployIdx, `${label}: SSH must sit under deploy job`);
    }
  });

  it("test:verify members partition into test:ci xor deploy-machine enumerator", () => {
    const holes = findVerifyPartitionHoles(PKG.scripts);
    assert.deepEqual(
      holes,
      [],
      holes.length
        ? `Partition holes:\n${holes.map((h) => `${h.file} (${h.reason})`).join("\n")}`
        : undefined,
    );
    const verify = parseVerifyMembers(PKG.scripts);
    const ci = ciVerifyMembers(PKG.scripts);
    assert.equal(
      ci.length + DEPLOY_MACHINE_VERIFY_SUITES.length,
      verify.length,
    );
    for (const m of DEPLOY_MACHINE_VERIFY_SUITES) {
      assert.equal(ci.includes(m), false, `CI must not include ${m}`);
      assert.ok(verify.includes(m), `enumerator member must be in test:verify: ${m}`);
    }
  });

  it("constructed: CI-runnable vacuous-green on absent deployments is red", () => {
    const planted = `
import { existsSync } from "node:fs";
import { join } from "node:path";
it("vacuous", () => {
  if (!existsSync(join(ROOT, "deployments"))) return;
  assert.equal(1, 0);
});
`;
    assert.equal(isVacuousGreenOnAbsentDeploymentsSource(planted), true);
    assert.equal(
      ciRunnableVacuousDeploymentsViolation({
        source: planted,
        declaredCiRunnable: true,
      }),
      "CI-runnable suite passes vacuously when deployments/ is absent",
    );
    assert.equal(
      ciRunnableVacuousDeploymentsViolation({
        source: planted,
        declaredCiRunnable: false,
      }),
      null,
    );
  });

  it("constructed: t.skip on absent deployments is vacuous-green (red when CI-runnable)", () => {
    const planted = `
import { access } from "node:fs/promises";
import path from "node:path";
it("maps unreachable", async (t) => {
  try {
    await access(path.join(ROOT, "deployments/svm-40168.json"));
  } catch {
    t.skip("deployments/svm-40168.json absent — CLI evidence gate");
    return;
  }
  assert.equal(1, 0);
});
`;
    assert.equal(isVacuousGreenOnAbsentDeploymentsSource(planted), true);
    assert.equal(
      ciRunnableVacuousDeploymentsViolation({
        source: planted,
        declaredCiRunnable: true,
      }),
      "CI-runnable suite passes vacuously when deployments/ is absent",
    );
  });

  it("live CI-reachable members are not vacuous-green on absent deployments", () => {
    const reachable = ciReachableTestFiles(PKG.scripts);
    for (const rel of reachable) {
      // This suite embeds planted fixtures for instrument 5.
      if (rel === "test/deploy-ponder-svm-ingest-ci-policy.test.ts") continue;
      const source = readFileSync(join(ROOT, rel), "utf8");
      assert.equal(
        ciRunnableVacuousDeploymentsViolation({
          source,
          declaredCiRunnable: true,
        }),
        null,
        `${rel} must not be vacuous-green on absent deployments/`,
      );
    }
  });

  it("constructed partition hole (in neither) is detected", () => {
    const scripts = {
      "test:verify":
        "node --import tsx --test test/a.test.ts test/commercial-active-manifest-policy.test.ts test/orphan.test.ts",
    };
    // Force ci members to exclude orphan by pretending orphan is not filtered —
    // findVerifyPartitionHoles uses real enumerator; orphan is in verify, not in
    // enumerator, and would be in ci. Plant in_both instead:
    const both = findVerifyPartitionHoles({
      "test:verify":
        "node --import tsx --test test/commercial-active-manifest-policy.test.ts",
    });
    // Only machine suite in verify → ci empty for that file, machine has it → ok partition.
    assert.deepEqual(both, []);

    // Inject a fake verify list via monkey: call find with a script that lists
    // a file that is neither in derived ci (because we add it only to verify
    // after filtering) — actually ciVerifyMembers = verify - machine, so any
    // non-machine verify file is always in ci. True "in neither" requires an
    // enumerator member missing from verify:
    const holes = findVerifyPartitionHoles({
      "test:verify": "node --import tsx --test test/a.test.ts",
    });
    assert.ok(
      holes.some(
        (h) =>
          h.file === "test/commercial-active-manifest-policy.test.ts" &&
          h.reason === "in_neither",
      ),
      "enumerator member absent from verify must be in_neither",
    );
  });

  it("every workflow uses: is local or SHA-pinned with exact release comment", () => {
    const files = workflowYamlFiles();
    assert.ok(
      files.length >= 3,
      "expected .yml/.yaml workflows under .github/workflows",
    );
    for (const file of files) {
      const yaml = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
      const bad = unpinnedUsesRefs(yaml);
      assert.deepEqual(
        bad,
        [],
        `${file}: uses must be ./… or owner/repo@<40-hex> # vX.Y.Z; got ${bad.join(", ")}`,
      );
    }
  });

  it("every workflow declares top-level permissions: contents: read", () => {
    const files = workflowYamlFiles();
    for (const file of files) {
      const yaml = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
      assert.equal(
        lacksTopLevelContentsRead(yaml),
        false,
        `${file}: missing top-level permissions: contents: read`,
      );
    }
  });

  it("only canary workflows grant a job write, and only issues: write", () => {
    const granted = workflowYamlFiles().filter((file) =>
      /^\s{6,}(?!contents:)\w[\w-]*: write\s*$/m.test(
        readFileSync(join(WORKFLOWS_DIR, file), "utf8"),
      ),
    );
    assert.deepEqual(granted, [
      "indexer-liveness.yml",
      "provider-canaries.yml",
    ]);
    const providerYaml = readFileSync(PROVIDER_CANARIES_WF, "utf8");
    assert.deepEqual(jobPermissionBlocks(providerYaml), [
      { job: "canaries", permissions: ["contents: read", "issues: write"] },
    ]);
    assert.equal(lacksTopLevelContentsRead(providerYaml), false);
    assert.ok(
      providerYaml.includes("pnpm provider:canaries --write-issues=true"),
      "the provider canaries workflow runs with issue writing",
    );
    const livenessYaml = readFileSync(INDEXER_LIVENESS_WF, "utf8");
    assert.deepEqual(jobPermissionBlocks(livenessYaml), [
      { job: "liveness", permissions: ["contents: read", "issues: write"] },
    ]);
    assert.equal(lacksTopLevelContentsRead(livenessYaml), false);
    assert.ok(
      livenessYaml.includes("pnpm indexer:liveness --write-issues=true"),
      "the indexer liveness workflow runs with issue writing",
    );
  });

  it("constructed: a job permission beyond contents: read + issues: write is red", () => {
    const planted = `jobs:
  canaries:
    permissions:
      contents: write
      issues: write
`;
    assert.notDeepEqual(jobPermissionBlocks(planted), [
      { job: "canaries", permissions: ["contents: read", "issues: write"] },
    ]);
  });

  it("constructed: mutable action tag is red vs live SHA pin", () => {
    const planted = "uses: actions/checkout@v5";
    assert.deepEqual(
      unpinnedUsesRefs(planted),
      ["actions/checkout@v5"],
      "planted @v5 must fail PINNED_USES",
    );
    const live = readFileSync(CI_WF, "utf8");
    assert.deepEqual(unpinnedUsesRefs(live), []);
  });

  it("constructed: list-item mutable uses tag is red", () => {
    const planted = "      - uses: actions/checkout@v5";
    assert.deepEqual(
      unpinnedUsesRefs(planted),
      ["actions/checkout@v5"],
      "planted list-item - uses: @v5 must fail PINNED_USES",
    );
    const live = readFileSync(CI_WF, "utf8");
    assert.deepEqual(unpinnedUsesRefs(live), []);
  });

  it("constructed: workflow without permissions block is red", () => {
    const planted = `name: X
on: push
jobs:
  gates:
    runs-on: ubuntu-latest
`;
    assert.equal(
      lacksTopLevelContentsRead(planted),
      true,
      "planted YAML without permissions must be red",
    );
    const live = readFileSync(CI_WF, "utf8");
    assert.equal(lacksTopLevelContentsRead(live), false);
  });
});

describe("workflow push path coverage", () => {
  it("star stops at a slash and double-star crosses it", () => {
    assert.equal(workflowPathsCover(["*.js"], "app.js"), true);
    assert.equal(workflowPathsCover(["*.js"], "src/app.js"), false);
    assert.equal(workflowPathsCover(["**.js"], "src/js/app.js"), true);
    // Neutral root `fixture-root/` is neither tracked nor gitignored — path
    // semantics only; documents root carries no meaning here.
    assert.equal(workflowPathsCover(["fixture-root/*"], "fixture-root/README.md"), true);
    assert.equal(
      workflowPathsCover(["fixture-root/*"], "fixture-root/mona/octocat.txt"),
      false,
    );
    assert.equal(
      workflowPathsCover(["fixture-root/**"], "fixture-root/mona/octocat.txt"),
      true,
    );
    assert.equal(
      workflowPathsCover(["fixture-root/**/*.md"], "fixture-root/README.md"),
      true,
    );
    assert.equal(
      workflowPathsCover(
        ["fixture-root/**/*.md"],
        "fixture-root/a/markdown/file.md",
      ),
      true,
    );
    assert.equal(workflowPathsCover(["**/README.md"], "README.md"), true);
    assert.equal(workflowPathsCover(["**/README.md"], "js/README.md"), true);
    assert.equal(workflowPathsCover(["*.jsx?"], "page.js"), true);
    assert.equal(workflowPathsCover(["*.jsx?"], "page.jsx"), true);
    assert.equal(workflowPathsCover(["*.jsx?"], "dir/page.jsx"), false);
    assert.equal(workflowPathsCover(["v[12].[0-9]+.[0-9]+"], "v1.10.1"), true);
    assert.equal(workflowPathsCover(["v[12].[0-9]+.[0-9]+"], "v2.0.0"), true);
    assert.equal(workflowPathsCover(["v[12].[0-9]+.[0-9]+"], "v3.0.0"), false);
  });

  it("a later negation excludes and a later positive pattern includes again", () => {
    const excluded = ["*.md", "!README.md"];
    assert.equal(workflowPathsCover(excluded, "hello.md"), true);
    assert.equal(workflowPathsCover(excluded, "README.md"), false);
    assert.equal(workflowPathsCover(excluded, "fixture-root/hello.md"), false);
    const reincluded = ["*.md", "!README.md", "README*"];
    assert.equal(workflowPathsCover(reincluded, "README.md"), true);
    assert.equal(workflowPathsCover(reincluded, "README.doc"), true);
  });

  it("empty or unparsable paths and an empty input set throw", () => {
    assert.throws(
      () => parseWorkflowPushPaths("name: x\n"),
      /workflow paths block is unparsable/,
    );
    assert.throws(
      () => parseWorkflowPushPaths("on: [\n"),
      /workflow paths block is unparsable/,
    );
    assert.throws(
      () => parseWorkflowPushPaths("on:\n  push:\n    paths:\n"),
      /workflow paths block is unparsable/,
    );
    assert.throws(
      () => parseWorkflowPushPaths("on:\n  push:\n    paths: []\n"),
      /workflow paths block is empty/,
    );
    assert.throws(
      () => uncoveredWorkflowInputs(["src/**"], []),
      /deploy input set is empty/,
    );
    assert.throws(
      () => uncoveredWorkflowInputs([], ["src/index.ts"]),
      /workflow paths block is empty/,
    );
    assert.throws(
      () => workflowPathsCover(["*?"], "a"),
      /unparsable workflow path pattern/,
    );
  });

  it("planted lib module imported by src/index.ts is uncovered when paths omit it", () => {
    const files = new Map<string, string>([
      ["ponder.config.ts", "export default {};\n"],
      ["ponder.schema.ts", "export {};\n"],
      ["src/api/index.ts", "export default {};\n"],
      ["src/index.ts", 'import "@/lib/planted.ts";\nexport {};\n'],
      ["lib/planted.ts", "export const planted = 1;\n"],
    ]);
    const inputs = [
      ...collectPonderGraph(ROOT, {
        indexingEntries: ["ponder.config.ts", "ponder.schema.ts", "src/index.ts"],
        apiEntries: ["src/api/index.ts"],
        fileContents: files,
      }).executable,
      "package.json",
    ];
    assert.ok(inputs.includes("lib/planted.ts"));
    const narrow = [
      "src/**",
      "ponder.config.ts",
      "ponder.schema.ts",
      "package.json",
    ];
    assert.deepEqual(uncoveredWorkflowInputs(narrow, inputs), [
      "lib/planted.ts",
    ]);
    assert.deepEqual(
      uncoveredWorkflowInputs([...narrow, "lib/**"], inputs),
      [],
    );
  });
});
