/**
 * Live chain adapter for ADR 0026 §f. Reads chain, dumps current ELFs into a
 * work directory, upgrades with --no-auto-extend, and sends SetGuardian.
 * Guardian is a public key. Keypair files are loaded for signing and never printed.
 * Previous binaries are not stored here; the durable store owns those files.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  decodeAscendingConfig,
  decodeCommerceConfig,
} from "../../lib/svm/decode-account-state.ts";
import { deriveSvmPdaForProgram } from "../../lib/svm/derive-pda.ts";
import { artifactDigestFromSo } from "./svm-devnet-evidence-write.ts";
import { parseProgramDataCapacityBytes } from "./svm-upgrade-in-place-assert.ts";
import {
  encodeSetGuardianData,
  type SixProgramKey,
  type UpgradeChain,
  type UpgradeProgramSnapshot,
} from "./svm-six-program-upgrade.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const require = createRequire(join(REPO_ROOT, "svm/lab/package.json"));
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} = require("@solana/web3.js") as typeof import("@solana/web3.js");

export type LiveUpgradeProgram = {
  key: SixProgramKey;
  programId: string;
  soPath: string;
};

function runSolana(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("solana", args, { encoding: "utf8", env: process.env });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function sha256Leading(bytes: Buffer, soBytes: number): string {
  return createHash("sha256").update(bytes.subarray(0, soBytes)).digest("hex");
}

export function createLiveUpgradeChain(args: {
  rpc: string;
  deployerKp: string;
  modeAuthorityKp: string;
  programs: readonly LiveUpgradeProgram[];
  workDir: string;
}): UpgradeChain & { dumpDir: string } {
  const byKey = new Map(args.programs.map((p) => [p.key, p]));
  const dumpDir = args.workDir;
  mkdirSync(dumpDir, { recursive: true });
  const conn = new Connection(args.rpc, "confirmed");

  function program(key: SixProgramKey): LiveUpgradeProgram {
    const row = byKey.get(key);
    if (row == null) {
      throw new Error(`svm-six-program-upgrade-live: missing program ${key}`);
    }
    return row;
  }

  async function dumpElf(programId: string, dest: string): Promise<Buffer> {
    const dump = runSolana(["program", "dump", programId, dest, "-u", args.rpc]);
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
      ]);
      if (show.status !== 0) {
        throw new Error(`svm-six-program-upgrade-live: program show failed for ${key}`);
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
      const { writeFileSync } = await import("node:fs");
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
    async guardianOf(saleKey) {
      const row = program(saleKey);
      const derived = await deriveSvmPdaForProgram({
        recipe: "kargain-consignment-base/config",
        programId: row.programId,
      });
      if (!derived.ok) {
        throw new Error(`svm-six-program-upgrade-live: config pda ${derived.detail}`);
      }
      const info = await conn.getAccountInfo(new PublicKey(derived.address));
      if (info == null) {
        throw new Error(`svm-six-program-upgrade-live: config missing for ${saleKey}`);
      }
      const decoded =
        saleKey === "kar_ascending"
          ? decodeAscendingConfig(new Uint8Array(info.data))
          : decodeCommerceConfig(new Uint8Array(info.data));
      if (!decoded.ok) {
        throw new Error(`svm-six-program-upgrade-live: ${decoded.cause}`);
      }
      return decoded.value.guardian;
    },
    async setGuardian(saleKey, guardian) {
      const row = program(saleKey);
      const derived = await deriveSvmPdaForProgram({
        recipe: "kargain-consignment-base/config",
        programId: row.programId,
      });
      if (!derived.ok) {
        throw new Error(`svm-six-program-upgrade-live: config pda ${derived.detail}`);
      }
      const authority = Keypair.fromSecretKey(
        Uint8Array.from(JSON.parse(readFileSync(args.modeAuthorityKp, "utf8")) as number[]),
      );
      const programName = saleKey === "kar_fixed_price" ? "kar-fixed-price" : "kar-ascending";
      const data = encodeSetGuardianData(
        programName,
        new PublicKey(guardian).toBytes(),
      );
      const ix = new TransactionInstruction({
        programId: new PublicKey(row.programId),
        keys: [
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
          { pubkey: new PublicKey(derived.address), isSigner: false, isWritable: true },
        ],
        data: Buffer.from(data),
      });
      await sendAndConfirmTransaction(conn, new Transaction().add(ix), [authority]);
    },
  };
}
