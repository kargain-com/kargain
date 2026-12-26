/**
 * Upgrade commercial BPF programs in place — program ids from COMMERCIAL_ACTIVE only.
 * Does not create program keypairs. Writes evidence via svm-devnet-evidence-write owner.
 *
 * Usage:
 *   pnpm svm:upgrade -- --programs kar_passport \
 *     --rpc <url> \
 *     --deployer-keypair <path> \
 *     --evidence deployments/svm-40168.json \
 *     [--dry-run]
 *
 *   pnpm svm:upgrade -- --six \
 *     --rpc <url> \
 *     --deployer-keypair <path> \
 *     --guardian <public-key> \
 *     --mode-authority-keypair <path> \
 *     --previous-dir <durable-dir> \
 *     [--rollback] \
 *     [--dry-run]
 *
 * Artifacts from svm-deploy-artifact shipping dir (deploy-v3) only — no --so-dir.
 * sourceGitHead in evidence = manifest gitHead from resolveDeployArtifact.
 *
 * --dry-run: show + UA + capacity + digests + retention + payer cost; no deploy, no evidence write.
 * Live upgrades pass --no-auto-extend (capacity must already fit; extend is maintainer-approved).
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  requireSvmCommercialActive,
  type SvmCommercialActiveStack,
} from "../lib/web3/commercial-active.js";
import {
  resolveIngestStartSlot,
  SVM_COMMERCIAL_PROGRAM_CENSUS,
} from "../lib/svm/ingest-config.js";
import {
  evaluateStartupRetention,
  startupRetentionUnavailableMessage,
} from "../lib/svm/startup-retention.js";
import {
  isSolanaRpcUnreachableError,
  postSolanaJsonRpc,
} from "../lib/svm/solana-json-rpc.js";
import { namespaceFromLayerZeroEid } from "../lib/web3/kargain-namespace.js";
import { requireDeployArtifact } from "./lib/svm-deploy-artifact.js";
import { assertSolanaUpgradeAuthorityMatchesDeployer } from "./lib/svm-deploy-plan.js";
import { loadSvmDevnetEvidence } from "./lib/load-deployment.js";
import {
  artifactDigestFromSo,
  mergeAndWriteSvmDevnetEvidence,
  type SvmProgramEvidencePatch,
} from "./lib/svm-devnet-evidence-write.js";
import {
  assertArtifactFitsProgramCapacity,
  assertPayerCoversUpgradeCost,
  assertProgramShowAllowsUpgrade,
  evaluateArtifactCapacityFit,
  parseProgramDataCapacityBytes,
} from "./lib/svm-upgrade-in-place-assert.js";
import {
  formatUpgradePlannedChangeTable,
  formatUpgradeProgramStatusTable,
  isAbsentProgramShowFailure,
  isTransportCliFailure,
  maskBase58Id,
  parseBalanceLamports,
  parseProgramShowAuthority,
  parseRentExemptLamports,
  sanitizeCliDetail,
  type UpgradePlannedChangeRow,
  type UpgradeProgramStatusRow,
} from "./lib/svm-upgrade-in-place-preflight.js";
import {
  SIX_PROGRAM_ORDER,
  rollbackSixProgramUpgrade,
  runSixProgramUpgrade,
  type SixProgramKey,
} from "./lib/svm-six-program-upgrade.js";
import { createDirectoryPreviousStore } from "./lib/svm-six-program-upgrade-store.js";
import { createLiveUpgradeChain } from "./lib/svm-six-program-upgrade-live.js";

/**
 * Per-request bound for upgrade-in-place retention probes (getFirstAvailableBlock,
 * getSlot) on tooling endpoint (SOLANA_RPC_URL via resolveIngestSolanaRpcUrl).
 * Bound rule: max(3_000, ceil_to_second(max(10 × p95, 3 × max))).
 * Measured on tooling_rpc, n=100: class bound = max derived = 7_000
 * (getFirstAvailableBlock p50=187.1 p95=210.7 max=2150.6; getSlot → 3_000).
 */
export const SVM_UPGRADE_IN_PLACE_RPC_TIMEOUT_MS = 7_000;

const CALLER = "svm-upgrade-in-place.ts";

async function upgradeInPlaceRpc<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
): Promise<T> {
  try {
    return await postSolanaJsonRpc<T>(
      rpcUrl,
      method,
      params,
      SVM_UPGRADE_IN_PLACE_RPC_TIMEOUT_MS,
    );
  } catch (err) {
    if (isSolanaRpcUnreachableError(err)) {
      throw new Error(
        `${CALLER}: RPC ${method} unreachable (${err instanceof Error ? err.name : "unreachable"})`,
      );
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${CALLER}: RPC ${method}: ${detail}`);
  }
}

const UPGRADABLE_EVIDENCE_KEYS = new Set(
  SVM_COMMERCIAL_PROGRAM_CENSUS.map((r) => r.evidenceKey),
);

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) {
    throw new Error(`missing ${name}`);
  }
  return process.argv[i + 1]!;
}

function optionalArg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return undefined;
  return process.argv[i + 1];
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

function registryProgramId(
  stack: SvmCommercialActiveStack,
  evidenceKey: string,
): string {
  const row = SVM_COMMERCIAL_PROGRAM_CENSUS.find((r) => r.evidenceKey === evidenceKey);
  if (!row) {
    throw new Error(`${CALLER}: unknown evidence key ${evidenceKey}`);
  }
  const id = stack[row.stackField];
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(
      `${CALLER}: COMMERCIAL_ACTIVE missing program id for ${evidenceKey}`,
    );
  }
  return id;
}

function runSolana(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("solana", args, {
    encoding: "utf8",
    env: process.env,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

async function assertConfiguredRpcRetention(
  rpcUrl: string,
  stack: SvmCommercialActiveStack,
): Promise<{
  requiredSlot: number;
  firstAvailableBlock: number;
  headSlot: number;
}> {
  const requiredSlot = resolveIngestStartSlot(stack);
  const firstAvailableBlock = Number(
    await upgradeInPlaceRpc(rpcUrl, "getFirstAvailableBlock", []),
  );
  const headSlot = Number(await upgradeInPlaceRpc(rpcUrl, "getSlot", []));
  if (!Number.isInteger(firstAvailableBlock) || !Number.isInteger(headSlot)) {
    throw new Error(`${CALLER}: RPC retention read returned non-integer slots`);
  }
  const result = evaluateStartupRetention({
    requiredSlot,
    firstAvailableBlock,
    headSlot,
  });
  if (!result.ok) {
    throw new Error(startupRetentionUnavailableMessage(result.detail));
  }
  return { requiredSlot, firstAvailableBlock, headSlot };
}

function sleepMs(ms: number): void {
  spawnSync("sleep", [String(ms / 1000)], { encoding: "utf8" });
}

function programShow(args: {
  programId: string;
  rpc: string;
  deployerKp: string;
  evidenceKey: string;
  attempts?: number;
}): { stdout: string; stderr: string } {
  const attempts = args.attempts ?? 4;
  let lastDetail = "";
  for (let i = 0; i < attempts; i++) {
    const show = runSolana([
      "program",
      "show",
      args.programId,
      "-u",
      args.rpc,
      "--keypair",
      args.deployerKp,
    ]);
    if (show.status === 0) {
      return { stdout: show.stdout, stderr: show.stderr };
    }
    lastDetail = sanitizeCliDetail(`${show.stdout}\n${show.stderr}`);
    if (isAbsentProgramShowFailure(lastDetail)) {
      throw new Error(
        `${CALLER}: ${args.evidenceKey} programId from registry is absent on-chain ` +
          `(program show exit ${show.status})`,
      );
    }
    if (i + 1 < attempts && isTransportCliFailure(lastDetail)) {
      sleepMs(1_000 * (i + 1));
      continue;
    }
    throw new Error(
      `${CALLER}: ${args.evidenceKey} program show failed (exit ${show.status}): ` +
        (lastDetail.slice(0, 400) || "no output"),
    );
  }
  throw new Error(
    `${CALLER}: ${args.evidenceKey} program show failed after retries: ` +
      (lastDetail.slice(0, 400) || "no output"),
  );
}

/** Rent-exempt minimum for a temporary upgrade buffer of `dataLength` bytes. */
function rentExemptLamportsForDataLength(dataLength: number, rpc: string): number {
  const r = runSolana([
    "rent",
    String(dataLength),
    "--lamports",
    "-u",
    rpc,
  ]);
  if (r.status !== 0) {
    throw new Error(
      `${CALLER}: solana rent failed for dataLength=${dataLength}: ` +
        sanitizeCliDetail(`${r.stdout}\n${r.stderr}`).slice(0, 240),
    );
  }
  return parseRentExemptLamports(`${r.stdout}\n${r.stderr}`);
}

function payerBalanceLamports(deployerKp: string, rpc: string): number {
  const r = runSolana([
    "balance",
    "-k",
    deployerKp,
    "-u",
    rpc,
    "--lamports",
  ]);
  if (r.status !== 0) {
    throw new Error(
      `${CALLER}: solana balance failed: ` +
        sanitizeCliDetail(`${r.stdout}\n${r.stderr}`).slice(0, 240),
    );
  }
  return parseBalanceLamports(`${r.stdout}\n${r.stderr}`);
}

async function mainSix(): Promise<void> {
  const dryRun = hasFlag("--dry-run");
  const rollback = hasFlag("--rollback");
  if (hasFlag("--stand")) {
    throw new Error(`${CALLER}: --stand removed — the stand uses its own upgrade tooling`);
  }
  const rpc = arg("--rpc");
  const deployerKp = arg("--deployer-keypair");
  const modeAuthorityKp = arg("--mode-authority-keypair");
  const guardian = optionalArg("--guardian") ?? "";
  const previousDir = arg("--previous-dir");
  const evidencePath = optionalArg("--evidence") ?? "deployments/svm-40168.json";
  const eid = Number(optionalArg("--eid") ?? "40168");

  const showDeployer = runSolana(["address", "-k", deployerKp]);
  if (showDeployer.status !== 0) {
    throw new Error(`${CALLER}: cannot read deployer address from keypair path`);
  }
  const deployerPub = showDeployer.stdout.trim();
  assertSolanaUpgradeAuthorityMatchesDeployer(deployerPub);

  const namespace = namespaceFromLayerZeroEid(eid);
  const stack = requireSvmCommercialActive(namespace);
  const ids: Record<SixProgramKey, string> = {
    kar_pro_pass: registryProgramId(stack, "kar_pro_pass"),
    kar_pro_staking: registryProgramId(stack, "kar_pro_staking"),
    kar_passport: registryProgramId(stack, "kar_passport"),
    kar_gateway: registryProgramId(stack, "kar_gateway"),
    kar_fixed_price: registryProgramId(stack, "kar_fixed_price"),
    kar_ascending: registryProgramId(stack, "kar_ascending"),
  };

  const programs = SIX_PROGRAM_ORDER.map((key) => {
    const resolved = requireDeployArtifact({ purpose: "upgradeable_ship", stem: key });
    return { key, programId: ids[key], soPath: resolved.path };
  });

  console.log(`==> six-program upgrade order ${SIX_PROGRAM_ORDER.join(" → ")}`);
  for (const row of programs) {
    const digest = artifactDigestFromSo(row.soPath);
    console.log(
      `==> ${row.key} id=${maskBase58Id(row.programId)} sha256=${digest.soSha256} bytes=${digest.soBytes}`,
    );
  }
  if (!rollback) {
    console.log(`==> guardian ${maskBase58Id(guardian)}`);
  }

  if (dryRun) {
    console.log("==> DRY-RUN complete — no transactions, no evidence write");
    return;
  }

  mkdirSync(previousDir, { recursive: true });
  const evidenceBefore = join(previousDir, "evidence-before.json");
  if (!existsSync(evidenceBefore) && existsSync(evidencePath)) {
    copyFileSync(evidencePath, evidenceBefore);
  }

  const chain = createLiveUpgradeChain({
    rpc,
    deployerKp,
    modeAuthorityKp,
    programs,
    workDir: join(previousDir, "work"),
  });
  const store = createDirectoryPreviousStore(previousDir);

  const writeEvidenceFromShipping = async (key: SixProgramKey) => {
    const row = programs.find((p) => p.key === key)!;
    const resolved = requireDeployArtifact({
      purpose: "upgradeable_ship",
      stem: key,
    });
    if (resolved.gitHead === undefined) {
      throw new Error(`${CALLER}: resolveDeployArtifact missing gitHead for ${key}`);
    }
    const digest = artifactDigestFromSo(row.soPath);
    mergeAndWriteSvmDevnetEvidence(evidencePath, {
      caller: CALLER,
      prior: loadSvmDevnetEvidence(eid),
      programs: {
        [key]: {
          programId: row.programId,
          soSha256: digest.soSha256,
          soBytes: digest.soBytes,
          sourceGitHead: resolved.gitHead,
          upgradeAuthority: deployerPub,
        },
      },
    });
    console.log(`==> evidence updated ${evidencePath} ${key}`);
  };

  const writeEvidenceFromSaved = async (key: SixProgramKey) => {
    if (!existsSync(evidenceBefore)) {
      throw new Error(`${CALLER}: evidence-before.json missing; cannot correct evidence after rollback`);
    }
    const priorDoc = JSON.parse(readFileSync(evidenceBefore, "utf8")) as {
      programs?: Record<
        string,
        {
          programId: string;
          soSha256?: string;
          soBytes?: number;
          sourceGitHead?: string;
          upgradeAuthority?: string;
        }
      >;
    };
    const saved = priorDoc.programs?.[key];
    if (
      saved?.soSha256 == null ||
      saved.soBytes == null ||
      saved.sourceGitHead == null
    ) {
      throw new Error(`${CALLER}: evidence-before missing digest for ${key}`);
    }
    mergeAndWriteSvmDevnetEvidence(evidencePath, {
      caller: CALLER,
      prior: loadSvmDevnetEvidence(eid),
      programs: {
        [key]: {
          programId: saved.programId,
          soSha256: saved.soSha256,
          soBytes: saved.soBytes,
          sourceGitHead: saved.sourceGitHead,
          upgradeAuthority: saved.upgradeAuthority ?? deployerPub,
        },
      },
    });
    console.log(`==> evidence restored ${evidencePath} ${key}`);
  };

  if (rollback) {
    const log = await rollbackSixProgramUpgrade({
      chain,
      store,
      afterRollback: writeEvidenceFromSaved,
    });
    for (const step of log) {
      console.log(`==> ${step.action} ${step.key}`);
    }
    console.log("==> six-program rollback complete");
    return;
  }

  const result = await runSixProgramUpgrade({
    chain,
    store,
    guardian,
    afterCheck: writeEvidenceFromShipping,
  });
  for (const step of result.log) {
    console.log(`==> ${step.action} ${step.key}`);
  }
  console.log("==> six-program upgrade complete");
}

async function main(): Promise<void> {
  if (hasFlag("--six")) {
    await mainSix();
    return;
  }
  const dryRun = hasFlag("--dry-run");
  const programsCsv = arg("--programs");
  const rpc = arg("--rpc");
  const deployerKp = arg("--deployer-keypair");
  const evidencePath =
    optionalArg("--evidence") ?? "deployments/svm-40168.json";
  const eid = Number(optionalArg("--eid") ?? "40168");

  if (process.argv.includes("--so-dir")) {
    throw new Error(
      `${CALLER}: --so-dir removed — shipping artifacts come only from svm-deploy-artifact deploy-v3`,
    );
  }

  const keys = programsCsv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (keys.length === 0) {
    throw new Error(`${CALLER}: --programs empty`);
  }
  for (const k of keys) {
    if (!UPGRADABLE_EVIDENCE_KEYS.has(k as never)) {
      throw new Error(
        `${CALLER}: ${k} is not a commercial evidence key — refuse (no new program ids here)`,
      );
    }
  }

  const namespace = namespaceFromLayerZeroEid(eid);
  const stack = requireSvmCommercialActive(namespace);

  const showDeployer = runSolana(["address", "-k", deployerKp]);
  if (showDeployer.status !== 0) {
    throw new Error(`${CALLER}: cannot read deployer address from keypair path`);
  }
  const deployerPub = showDeployer.stdout.trim();
  assertSolanaUpgradeAuthorityMatchesDeployer(deployerPub);

  const retention = await assertConfiguredRpcRetention(rpc, stack);
  console.log(
    `==> retention ok requiredSlot=${retention.requiredSlot} ` +
      `firstAvailableBlock=${retention.firstAvailableBlock} headSlot=${retention.headSlot}`,
  );

  const prior = loadSvmDevnetEvidence(eid);
  const patches: Record<string, SvmProgramEvidencePatch> = {};
  const planned: UpgradePlannedChangeRow[] = [];
  const capacityFailures: string[] = [];
  const bufferRents: number[] = [];
  const statusRows: UpgradeProgramStatusRow[] = [];
  /** Per-key resolved shipping artifact (path + manifest gitHead). */
  const resolvedByKey = new Map<
    string,
    { path: string; gitHead: string; digest: ReturnType<typeof artifactDigestFromSo> }
  >();

  for (const evidenceKey of keys) {
    const programId = registryProgramId(stack, evidenceKey);
    const show = programShow({
      programId,
      rpc,
      deployerKp,
      evidenceKey,
    });
    const showText = `${show.stdout}\n${show.stderr}`;
    assertProgramShowAllowsUpgrade({
      showText,
      programId,
      deployerPubkey: deployerPub,
      evidenceKey,
      caller: CALLER,
    });
    const deployedCapacityBytes = parseProgramDataCapacityBytes(showText);
    const parsedShow = parseProgramShowAuthority(showText);
    console.log(
      `==> on-chain ${evidenceKey} id=${maskBase58Id(programId)} ` +
        `owner=${parsedShow.ownerLine ?? "absent"} ` +
        `authority=${parsedShow.authority ? maskBase58Id(parsedShow.authority) : "absent"} ` +
        `dataLength=${deployedCapacityBytes}`,
    );

    const resolved = requireDeployArtifact({
      purpose: "upgradeable_ship",
      stem: evidenceKey,
    });
    if (resolved.gitHead === undefined) {
      throw new Error(
        `${CALLER}: resolveDeployArtifact missing gitHead for ${evidenceKey}`,
      );
    }
    const digest = artifactDigestFromSo(resolved.path);
    resolvedByKey.set(evidenceKey, {
      path: resolved.path,
      gitHead: resolved.gitHead,
      digest,
    });
    console.log(
      `==> artifact ${evidenceKey} path=${resolved.path} sha256=${digest.soSha256} ` +
        `bytes=${digest.soBytes} manifestGitHead=${resolved.gitHead}`,
    );

    const fit = evaluateArtifactCapacityFit({
      evidenceKey,
      programId,
      deployedCapacityBytes,
      artifactBytes: digest.soBytes,
      caller: CALLER,
    });
    const priorProg = prior?.programs?.[evidenceKey as keyof typeof prior.programs];
    planned.push({
      evidenceKey,
      maskedProgramId: maskBase58Id(programId),
      priorDigest: priorProg?.soSha256 ?? "absent",
      newDigest: digest.soSha256,
      priorDeploySlot:
        priorProg?.deploySlot != null ? String(priorProg.deploySlot) : "absent",
      soBytes: digest.soBytes,
      deployedCapacityBytes,
      fits: fit.ok ? "yes" : "no",
      deficitBytes: fit.ok ? 0 : fit.deficitBytes,
    });
    if (!fit.ok) {
      capacityFailures.push(fit.message);
    } else {
      bufferRents.push(rentExemptLamportsForDataLength(digest.soBytes, rpc));
    }

    if (dryRun) {
      statusRows.push({
        evidenceKey,
        maskedProgramId: maskBase58Id(programId),
        outcome: "skipped",
        detail: fit.ok ? "dry-run" : "capacity_insufficient",
      });
      continue;
    }

    if (!fit.ok) {
      statusRows.push({
        evidenceKey,
        maskedProgramId: maskBase58Id(programId),
        outcome: "skipped",
        detail: "capacity_insufficient",
      });
      continue;
    }
  }

  const payerLamports = payerBalanceLamports(deployerKp, rpc);
  const estimatedCostLamports = bufferRents.reduce((a, b) => a + b, 0);
  console.log(
    `==> payerLamports=${payerLamports} estimatedCostLamports=${estimatedCostLamports} ` +
      `(sum of solana rent <soBytes> --lamports for programs that fit)`,
  );

  const uniqueHeads = [
    ...new Set([...resolvedByKey.values()].map((r) => r.gitHead)),
  ];
  console.log(`==> sourceGitHead(from manifest)=${uniqueHeads.join(",")}`);
  console.log(formatUpgradePlannedChangeTable(planned));

  if (capacityFailures.length > 0) {
    console.log(formatUpgradeProgramStatusTable(statusRows));
    throw new Error(capacityFailures.join("\n"));
  }
  assertPayerCoversUpgradeCost({
    payerLamports,
    estimatedCostLamports,
    caller: CALLER,
  });

  if (dryRun) {
    console.log(formatUpgradeProgramStatusTable(statusRows));
    console.log(
      "==> DRY-RUN complete — no transactions, no evidence write; deploySlot unchanged",
    );
    for (const evidenceKey of keys) {
      const r = resolvedByKey.get(evidenceKey)!;
      console.log(
        `==> would-write evidence ${evidenceKey}: soSha256=${r.digest.soSha256} ` +
          `soBytes=${r.digest.soBytes} sourceGitHead=${r.gitHead}`,
      );
    }
    return;
  }

  for (const evidenceKey of keys) {
    const programId = registryProgramId(stack, evidenceKey);
    const resolved = resolvedByKey.get(evidenceKey)!;
    const { path: soPath, gitHead: sourceGitHead, digest } = resolved;
    assertArtifactFitsProgramCapacity({
      evidenceKey,
      programId,
      deployedCapacityBytes: planned.find((r) => r.evidenceKey === evidenceKey)!
        .deployedCapacityBytes,
      artifactBytes: digest.soBytes,
      caller: CALLER,
    });

    console.log(
      `==> upgrade ${evidenceKey} → ${maskBase58Id(programId)} (--no-auto-extend)`,
    );
    const deploy = runSolana([
      "program",
      "deploy",
      soPath,
      "--program-id",
      programId,
      "--upgrade-authority",
      deployerKp,
      "--keypair",
      deployerKp,
      "--no-auto-extend",
      "-u",
      rpc,
    ]);
    if (deploy.status !== 0) {
      console.error(sanitizeCliDetail(deploy.stdout));
      console.error(sanitizeCliDetail(deploy.stderr));
      statusRows.push({
        evidenceKey,
        maskedProgramId: maskBase58Id(programId),
        outcome: "failed",
        detail: `deploy_exit_${deploy.status}`,
      });
      console.log(formatUpgradeProgramStatusTable(statusRows));
      throw new Error(`${CALLER}: solana program deploy failed for ${evidenceKey}`);
    }

    patches[evidenceKey] = {
      programId,
      soSha256: digest.soSha256,
      soBytes: digest.soBytes,
      sourceGitHead,
      upgradeAuthority: deployerPub,
    };
    statusRows.push({
      evidenceKey,
      maskedProgramId: maskBase58Id(programId),
      outcome: "upgraded",
      detail: "ok",
    });
  }

  console.log(formatUpgradeProgramStatusTable(statusRows));
  mergeAndWriteSvmDevnetEvidence(evidencePath, {
    caller: CALLER,
    prior,
    programs: patches,
  });
  console.log(`==> evidence updated ${evidencePath}`);
}

function isExecutedAsCli(): boolean {
  const entry = process.argv[1];
  if (entry == null) return false;
  return /svm-upgrade-in-place\.(ts|js|mjs|cjs)$/.test(entry);
}

if (isExecutedAsCli()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
