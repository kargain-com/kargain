/**
 * Upgrade commercial BPF programs in place — program ids from COMMERCIAL_ACTIVE only.
 * One operation for any subset of the six programs, always in ADR 0026 §f order.
 * Does not create program keypairs. Writes evidence via svm-devnet-evidence-write owner.
 *
 * Usage:
 *   pnpm svm:upgrade -- --rpc <url> --previous-dir <durable-dir> [--programs a,b] [--dry-run] [--rollback]
 *
 * The command materializes the deployer key through svm-materialize-deployer and
 * deletes the folder on every exit. Forward upgrade artifacts come from deploy-v3 only.
 * Rollback reads the saved previous binaries and the record from before the upgrade.
 * Dry-run reads authority, capacity, SOL for the largest buffer, tree, and artifacts.
 * Live upgrades pass --no-auto-extend. SOLANA_UPGRADE_AUTHORITY is required and
 * must equal the deployer pubkey.
 */

import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import type { SvmDevnetEvidence } from "../lib/svm/devnet-evidence.js";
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
import {
  requireCleanGitForShippingBuild,
  requireDeployArtifact,
} from "./lib/svm-deploy-artifact.js";
import { assertSolanaUpgradeAuthorityMatchesDeployer } from "./lib/svm-deploy-plan.js";
import {
  artifactDigestFromSo,
  mergeAndWriteSvmDevnetEvidence,
} from "./lib/svm-devnet-evidence-write.js";
import {
  assertProgramShowAllowsUpgrade,
  evaluateArtifactCapacityFit,
  parseProgramDataCapacityBytes,
  assertPayerCoversUpgradeCost,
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
  inspectUpgradeOperation,
  resolveUpgradeProgramList,
  rollbackSixProgramUpgrade,
  runSixProgramUpgrade,
  type SixProgramKey,
} from "./lib/svm-six-program-upgrade.js";
import { createDirectoryPreviousStore } from "./lib/svm-six-program-upgrade-store.js";
import {
  closeUpgradeBuffers,
  createLiveUpgradeChain,
} from "./lib/svm-six-program-upgrade-live.js";
import { withMaterializedSolanaDeployer } from "./lib/svm-materialize-deployer.js";
import { assertAgaveCliReady } from "./lib/svm-agave-cli.js";
import { runSolanaCli } from "./lib/svm-solana-cli.js";
import { programBinaryDigest } from "./lib/svm-program-binary-identity.js";

const require = createRequire(import.meta.url);
try {
  require("dotenv").config({ path: ".env.local" });
} catch {
  /* optional */
}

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

function loadEvidenceAt(path: string): SvmDevnetEvidence | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SvmDevnetEvidence;
  } catch {
    return null;
  }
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

async function runSolana(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    return await runSolanaCli(args);
  } catch (err) {
    throw new Error(`${CALLER}: ${err instanceof Error ? err.message : String(err)}`);
  }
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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function programShow(args: {
  programId: string;
  rpc: string;
  deployerKp: string;
  evidenceKey: string;
  attempts?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const attempts = args.attempts ?? 4;
  let lastDetail = "";
  for (let i = 0; i < attempts; i++) {
    const show = await runSolana([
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
      await sleepMs(1_000 * (i + 1));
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

async function rentExemptLamportsForDataLength(dataLength: number, rpc: string): Promise<number> {
  const r = await runSolana(["rent", String(dataLength), "--lamports", "-u", rpc]);
  if (r.status !== 0) {
    throw new Error(
      `${CALLER}: solana rent failed for dataLength=${dataLength}: ` +
        sanitizeCliDetail(`${r.stdout}\n${r.stderr}`).slice(0, 240),
    );
  }
  return parseRentExemptLamports(`${r.stdout}\n${r.stderr}`);
}

async function payerBalanceLamports(deployerKp: string, rpc: string): Promise<number> {
  const r = await runSolana([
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

async function main(): Promise<void> {
  if (process.argv.includes("--so-dir")) {
    throw new Error(
      `${CALLER}: --so-dir removed — shipping artifacts come only from svm-deploy-artifact deploy-v3`,
    );
  }
  if (
    hasFlag("--six") ||
    hasFlag("--guardian") ||
    hasFlag("--deployer-keypair") ||
    hasFlag("--mode-authority-keypair")
  ) {
    throw new Error(
      `${CALLER}: --six / --guardian / --deployer-keypair / --mode-authority-keypair removed; ` +
        `the command materializes the deployer and SetGuardian is not part of the upgrade`,
    );
  }

  assertAgaveCliReady({ needBuild: false });

  const dryRun = hasFlag("--dry-run");
  const rollback = hasFlag("--rollback");
  const rpc = arg("--rpc");
  const previousDir = arg("--previous-dir");
  const evidencePath = optionalArg("--evidence") ?? "deployments/svm-40168.json";
  const eid = Number(optionalArg("--eid") ?? "40168");
  const programs = resolveUpgradeProgramList(optionalArg("--programs"));
  if (!rollback) {
    requireCleanGitForShippingBuild();
  }

  await withMaterializedSolanaDeployer(async (mat) => {
    const deployerKp = mat.keypairPath;
    const deployerPub = mat.pubkey;
    assertSolanaUpgradeAuthorityMatchesDeployer(deployerPub);

    const namespace = namespaceFromLayerZeroEid(eid);
    const stack = requireSvmCommercialActive(namespace);
    const retention = await assertConfiguredRpcRetention(rpc, stack);
    console.log(
      `==> retention ok requiredSlot=${retention.requiredSlot} ` +
        `firstAvailableBlock=${retention.firstAvailableBlock} headSlot=${retention.headSlot}`,
    );

    const resolvedByKey = new Map<
      SixProgramKey,
      { path: string; gitHead: string }
    >();
    const livePrograms = programs.map((key) => {
      if (rollback) {
        return {
          key,
          programId: registryProgramId(stack, key),
        };
      }
      const resolved = requireDeployArtifact({
        purpose: "upgradeable_ship",
        stem: key,
      });
      if (resolved.gitHead === undefined) {
        throw new Error(`${CALLER}: resolveDeployArtifact missing gitHead for ${key}`);
      }
      resolvedByKey.set(key, { path: resolved.path, gitHead: resolved.gitHead });
      return {
        key,
        programId: registryProgramId(stack, key),
        soPath: resolved.path,
        gitHead: resolved.gitHead,
      };
    });

    const prior = loadEvidenceAt(evidencePath);
    const planned: UpgradePlannedChangeRow[] = [];
    const capacityFailures: string[] = [];
    const statusRows: UpgradeProgramStatusRow[] = [];
    let largestBufferRent = 0;

    console.log(`==> upgrade order ${programs.join(" → ")}`);
    for (const row of livePrograms) {
      const show = await programShow({
        programId: row.programId,
        rpc,
        deployerKp,
        evidenceKey: row.key,
      });
      const showText = `${show.stdout}\n${show.stderr}`;
      assertProgramShowAllowsUpgrade({
        showText,
        programId: row.programId,
        deployerPubkey: deployerPub,
        evidenceKey: row.key,
        caller: CALLER,
      });
      const deployedCapacityBytes = parseProgramDataCapacityBytes(showText);
      const parsedShow = parseProgramShowAuthority(showText);
      console.log(
        `==> on-chain ${row.key} id=${maskBase58Id(row.programId)} ` +
          `owner=${parsedShow.ownerLine ?? "absent"} ` +
          `authority=${parsedShow.authority ? maskBase58Id(parsedShow.authority) : "absent"} ` +
          `dataLength=${deployedCapacityBytes}`,
      );
      if (rollback) {
        continue;
      }
      const resolved = resolvedByKey.get(row.key)!;
      const digest = programBinaryDigest(readFileSync(resolved.path));
      console.log(
        `==> artifact ${row.key} path=${resolved.path} sha256=${digest.digest} ` +
          `bytes=${digest.bytes} manifestGitHead=${resolved.gitHead}`,
      );
      const fit = evaluateArtifactCapacityFit({
        evidenceKey: row.key,
        programId: row.programId,
        deployedCapacityBytes,
        artifactBytes: digest.bytes,
        caller: CALLER,
      });
      const priorProg = prior?.programs?.[row.key as keyof typeof prior.programs];
      planned.push({
        evidenceKey: row.key,
        maskedProgramId: maskBase58Id(row.programId),
        priorDigest: priorProg?.soSha256 ?? "absent",
        newDigest: digest.digest,
        priorDeploySlot:
          priorProg?.deploySlot != null ? String(priorProg.deploySlot) : "absent",
        soBytes: digest.bytes,
        deployedCapacityBytes,
        fits: fit.ok ? "yes" : "no",
        deficitBytes: fit.ok ? 0 : fit.deficitBytes,
      });
      if (!fit.ok) {
        capacityFailures.push(fit.message);
        statusRows.push({
          evidenceKey: row.key,
          maskedProgramId: maskBase58Id(row.programId),
          outcome: "skipped",
          detail: "capacity_insufficient",
        });
      } else {
        largestBufferRent = Math.max(
          largestBufferRent,
          await rentExemptLamportsForDataLength(digest.bytes, rpc),
        );
        if (dryRun) {
          statusRows.push({
            evidenceKey: row.key,
            maskedProgramId: maskBase58Id(row.programId),
            outcome: "skipped",
            detail: "dry-run",
          });
        }
      }
    }

    if (!rollback) {
      const payerLamports = await payerBalanceLamports(deployerKp, rpc);
      console.log(
        `==> payerLamports=${payerLamports} largestBufferRentLamports=${largestBufferRent} ` +
          `(solana rent <soBytes> --lamports of the largest artifact that fits)`,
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
        estimatedCostLamports: largestBufferRent,
        caller: CALLER,
      });
    }

    if (!dryRun) {
      mkdirSync(previousDir, { recursive: true });
    }
    const recordDigest = (key: SixProgramKey): string | null => {
      const row = prior?.programs?.[key as keyof typeof prior.programs];
      return row?.soSha256 ?? null;
    };
    const inspectChain = createLiveUpgradeChain({
      rpc,
      deployerKp,
      programs: livePrograms,
      workDir: dryRun ? join(mat.workDir, "dump") : join(previousDir, "work"),
      recordDigest,
    });
    const inspectStore = createDirectoryPreviousStore(previousDir);
    if (!rollback) {
      await inspectUpgradeOperation({
        chain: inspectChain,
        store: inspectStore,
        programs,
      });
    }

    const evidenceBefore = join(previousDir, "evidence-before.json");
    if (rollback) {
      const previous = await inspectStore.load();
      if (previous == null) {
        throw new Error("svm-six-program-upgrade: no saved previous binaries to roll back");
      }
      if (!existsSync(evidenceBefore)) {
        throw new Error(
          `${CALLER}: no record from before the upgrade`,
        );
      }
      if (dryRun) {
        for (const key of [...programs].reverse()) {
          const prior = previous.get(key);
          if (prior == null) {
            continue;
          }
          const now = await inspectChain.snapshot(key);
          if (now.digest !== prior.digest) {
            console.log(`==> would restore ${key} sha256=${prior.digest}`);
          } else {
            console.log(`==> already at saved ${key} sha256=${prior.digest}`);
          }
        }
        console.log(
          "==> DRY-RUN complete — no transactions, no evidence write; deploySlot unchanged",
        );
        return;
      }
    }

    if (dryRun) {
      console.log(formatUpgradeProgramStatusTable(statusRows));
      console.log(
        "==> DRY-RUN complete — no transactions, no evidence write; deploySlot unchanged",
      );
      for (const row of livePrograms) {
        const resolved = resolvedByKey.get(row.key)!;
        const digest = programBinaryDigest(readFileSync(resolved.path));
        console.log(
          `==> would-write evidence ${row.key}: soSha256=${digest.digest} ` +
            `soBytes=${digest.bytes} sourceGitHead=${resolved.gitHead}`,
        );
      }
      return;
    }

    if (!rollback && !existsSync(evidenceBefore) && existsSync(evidencePath)) {
      copyFileSync(evidencePath, evidenceBefore);
    }

    await closeUpgradeBuffers({ rpc, deployerKp, recipient: deployerPub });

    const chain = inspectChain;
    const store = inspectStore;

    const writeEvidenceFromShipping = async (key: SixProgramKey) => {
      const row = livePrograms.find((p) => p.key === key)!;
      const resolved = resolvedByKey.get(key)!;
      const digest = artifactDigestFromSo(resolved.path);
      mergeAndWriteSvmDevnetEvidence(evidencePath, {
        caller: CALLER,
        prior: loadEvidenceAt(evidencePath),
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
        throw new Error(`${CALLER}: no record from before the upgrade`);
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
        prior: loadEvidenceAt(evidencePath),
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
        programs,
        afterRollback: writeEvidenceFromSaved,
      });
      for (const step of log) {
        console.log(`==> ${step.action} ${step.key}`);
      }
      await closeUpgradeBuffers({ rpc, deployerKp, recipient: deployerPub });
      console.log(formatUpgradeProgramStatusTable(
        programs.map((key) => ({
          evidenceKey: key,
          maskedProgramId: maskBase58Id(registryProgramId(stack, key)),
          outcome: "upgraded" as const,
          detail: "rollback",
        })),
      ));
      console.log("==> rollback complete");
      return;
    }

    const result = await runSixProgramUpgrade({
      chain,
      store,
      programs,
      afterCheck: writeEvidenceFromShipping,
      afterRollback: writeEvidenceFromSaved,
    });
    for (const step of result.log) {
      console.log(`==> ${step.action} ${step.key}`);
      statusRows.push({
        evidenceKey: step.key,
        maskedProgramId: maskBase58Id(registryProgramId(stack, step.key)),
        outcome: step.action === "skip_already" ? "skipped" : "upgraded",
        detail: step.action,
      });
    }
    await closeUpgradeBuffers({ rpc, deployerKp, recipient: deployerPub });
    console.log(formatUpgradeProgramStatusTable(statusRows));
    console.log("==> upgrade complete (--no-auto-extend)");
  });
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
