/**
 * Live chain adapter for ADR 0026 §f. Reads chain, dumps current ELFs into a
 * work directory, upgrades with --no-auto-extend. Keypair files are loaded for
 * signing and never printed. Previous binaries are not stored here.
 * Every Solana CLI call passes -u and --keypair; the default CLI key is unused.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { artifactDigestFromSo } from "./svm-devnet-evidence-write.ts";
import { parseProgramDataCapacityBytes } from "./svm-upgrade-in-place-assert.ts";
import type {
  SixProgramKey,
  UpgradeChain,
  UpgradeProgramSnapshot,
} from "./svm-six-program-upgrade.ts";

export type LiveUpgradeProgram = {
  key: SixProgramKey;
  programId: string;
  soPath: string;
};

function runSolana(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("solana", args, { encoding: "utf8", env: process.env });
  if (r.error) {
    throw new Error(
      `svm-six-program-upgrade-live: solana cannot start (${r.error.message})`,
    );
  }
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function sha256Leading(bytes: Buffer, soBytes: number): string {
  return createHash("sha256").update(bytes.subarray(0, soBytes)).digest("hex");
}

export function closeUpgradeBuffers(args: {
  rpc: string;
  deployerKp: string;
  recipient: string;
}): void {
  const closed = runSolana([
    "program",
    "close",
    "--buffers",
    "--authority",
    args.deployerKp,
    "--keypair",
    args.deployerKp,
    "--recipient",
    args.recipient,
    "-u",
    args.rpc,
  ]);
  const text = `${closed.stdout}\n${closed.stderr}`;
  if (closed.status !== 0 && !/no buffers|0 buffers/i.test(text)) {
    throw new Error(
      `svm-six-program-upgrade-live: close buffers failed: ${text.trim().slice(0, 400)}`,
    );
  }
}

export function createLiveUpgradeChain(args: {
  rpc: string;
  deployerKp: string;
  programs: readonly LiveUpgradeProgram[];
  workDir: string;
}): UpgradeChain & { dumpDir: string } {
  const byKey = new Map(args.programs.map((p) => [p.key, p]));
  const dumpDir = args.workDir;
  mkdirSync(dumpDir, { recursive: true });

  function program(key: SixProgramKey): LiveUpgradeProgram {
    const row = byKey.get(key);
    if (row == null) {
      throw new Error(`svm-six-program-upgrade-live: missing program ${key}`);
    }
    return row;
  }

  async function dumpElf(programId: string, dest: string): Promise<Buffer> {
    const dump = runSolana([
      "program",
      "dump",
      programId,
      dest,
      "-u",
      args.rpc,
      "--keypair",
      args.deployerKp,
    ]);
    if (dump.status !== 0) {
      throw new Error(`svm-six-program-upgrade-live: dump failed for ${programId}`);
    }
    return readFileSync(dest);
  }

  return {
    dumpDir,
    async snapshot(key) {
      const row = program(key);
      const shipping = artifactDigestFromSo(row.soPath);
      const show = runSolana([
        "program",
        "show",
        row.programId,
        "-u",
        args.rpc,
        "--keypair",
        args.deployerKp,
      ]);
      if (show.status !== 0) {
        throw new Error(
          `svm-six-program-upgrade-live: program show failed for ${key}: ` +
            `${show.stderr || show.stdout}`.trim().slice(0, 400),
        );
      }
      const dest = join(dumpDir, `${key}.so`);
      const dumped = await dumpElf(row.programId, dest);
      const digest =
        dumped.byteLength >= shipping.soBytes
          ? sha256Leading(dumped, shipping.soBytes)
          : createHash("sha256").update(dumped).digest("hex");
      return {
        programId: row.programId,
        digest,
        capacityBytes: parseProgramDataCapacityBytes(`${show.stdout}\n${show.stderr}`),
        previousElf: dumped,
      } satisfies UpgradeProgramSnapshot;
    },
    async shippingDigest(key) {
      return artifactDigestFromSo(program(key).soPath).soSha256;
    },
    async shippingBytes(key) {
      return artifactDigestFromSo(program(key).soPath).soBytes;
    },
    async upgrade(key) {
      const row = program(key);
      const deploy = runSolana([
        "program",
        "deploy",
        row.soPath,
        "--program-id",
        row.programId,
        "--upgrade-authority",
        args.deployerKp,
        "--keypair",
        args.deployerKp,
        "--no-auto-extend",
        "-u",
        args.rpc,
      ]);
      if (deploy.status !== 0) {
        throw new Error(`svm-six-program-upgrade-live: upgrade failed for ${key}`);
      }
    },
    async rollback(key, previousElf) {
      const row = program(key);
      const dest = join(dumpDir, `${key}-rollback.so`);
      let end = previousElf.byteLength;
      while (end > 0 && previousElf[end - 1] === 0) end -= 1;
      writeFileSync(dest, previousElf.subarray(0, end));
      const deploy = runSolana([
        "program",
        "deploy",
        dest,
        "--program-id",
        row.programId,
        "--upgrade-authority",
        args.deployerKp,
        "--keypair",
        args.deployerKp,
        "--no-auto-extend",
        "-u",
        args.rpc,
      ]);
      if (deploy.status !== 0) {
        throw new Error(`svm-six-program-upgrade-live: rollback failed for ${key}`);
      }
    },
  };
}
