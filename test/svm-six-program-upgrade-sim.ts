/**
 * Simulated-chain driver for ADR 0026 §f. One process runs one action against
 * files that survive the process. Used by the upgrade-operation tests.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { synthesizeElf64WithEFlags } from "../scripts/lib/svm-deploy-artifact.ts";
import { programBinaryDigest } from "../scripts/lib/svm-program-binary-identity.ts";
import {
  rollbackSixProgramUpgrade,
  runSixProgramUpgrade,
  SIX_PROGRAM_ORDER,
  type SixProgramKey,
  type UpgradeChain,
  type UpgradeProgramSnapshot,
} from "../scripts/lib/svm-six-program-upgrade.ts";
import { createDirectoryPreviousStore } from "../scripts/lib/svm-six-program-upgrade-store.ts";

const OLD_ELF = synthesizeElf64WithEFlags(0x1);
const NEW_ELF = synthesizeElf64WithEFlags(0x3);
const OLD_DIGEST = programBinaryDigest(OLD_ELF).digest;
const NEW_DIGEST = programBinaryDigest(NEW_ELF).digest;

type SimProgram = {
  programId: string;
  digest: string;
  capacityBytes: number;
  previousElf: number[];
};

type SimChainFile = {
  programs: Record<string, SimProgram>;
};

function arg(flag: string): string {
  const i = process.argv.indexOf(flag);
  if (i < 0 || process.argv[i + 1] == null) {
    throw new Error(`missing ${flag}`);
  }
  return process.argv[i + 1]!;
}

function optionalArg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  if (i < 0) return undefined;
  return process.argv[i + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function chainPath(dir: string): string {
  return join(dir, "chain.json");
}

function readChain(dir: string): SimChainFile {
  return JSON.parse(readFileSync(chainPath(dir), "utf8")) as SimChainFile;
}

function writeChain(dir: string, chain: SimChainFile): void {
  writeFileSync(chainPath(dir), `${JSON.stringify(chain, null, 2)}\n`);
}

function writeEvidence(path: string, chain: SimChainFile): void {
  const programs: Record<string, { digest: string }> = {};
  for (const key of SIX_PROGRAM_ORDER) {
    programs[key] = { digest: chain.programs[key]!.digest };
  }
  writeFileSync(path, `${JSON.stringify({ programs }, null, 2)}\n`);
}

function writeEvidenceKey(evidencePath: string, chainDir: string, key: SixProgramKey): void {
  const file = readChain(chainDir);
  const evidence = existsSync(evidencePath)
    ? (JSON.parse(readFileSync(evidencePath, "utf8")) as {
        programs: Record<string, { digest: string }>;
      })
    : { programs: {} };
  evidence.programs[key] = { digest: file.programs[key]!.digest };
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
}

function fileChain(
  dir: string,
  evidencePath: string,
  opts: { failOn?: string; skipCheck?: string },
): UpgradeChain {
  return {
    async snapshot(key) {
      const row = readChain(dir).programs[key]!;
      return {
        programId: row.programId,
        digest: row.digest,
        capacityBytes: row.capacityBytes,
        previousElf: Uint8Array.from(row.previousElf),
      } satisfies UpgradeProgramSnapshot;
    },
    async shippingDigest() {
      return NEW_DIGEST;
    },
    async shippingBytes() {
      return NEW_ELF.byteLength;
    },
    async recordDigest(key) {
      if (!existsSync(evidencePath)) return OLD_DIGEST;
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
        programs?: Record<string, { digest?: string }>;
      };
      return evidence.programs?.[key]?.digest ?? null;
    },
    async upgrade(key) {
      if (opts.failOn === key) {
        throw new Error(`planted fail ${key}`);
      }
      const chain = readChain(dir);
      const row = chain.programs[key]!;
      if (opts.skipCheck !== key) {
        row.digest = NEW_DIGEST;
        row.previousElf = [...NEW_ELF];
      }
      writeChain(dir, chain);
    },
    async rollback(key, previousElf) {
      const chain = readChain(dir);
      const row = chain.programs[key]!;
      row.digest = programBinaryDigest(previousElf).digest;
      row.previousElf = [...previousElf];
      writeChain(dir, chain);
    },
  };
}

async function main(): Promise<void> {
  const chainDir = arg("--chain-dir");
  const savedDir = arg("--saved-dir");
  const evidencePath = arg("--evidence");
  mkdirSync(chainDir, { recursive: true });
  const chain = fileChain(chainDir, evidencePath, {
    failOn: optionalArg("--fail-on"),
    skipCheck: optionalArg("--skip-check"),
  });
  const store = createDirectoryPreviousStore(savedDir);
  const crashBeforeEvidence = hasFlag("--crash-before-evidence");
  const stopAfter = optionalArg("--stop-after") as SixProgramKey | undefined;
  const afterRollback = async (key: SixProgramKey) => {
    writeEvidenceKey(evidencePath, chainDir, key);
  };

  if (hasFlag("--rollback")) {
    await rollbackSixProgramUpgrade({
      chain,
      store,
      afterRollback,
    });
    return;
  }

  await runSixProgramUpgrade({
    chain,
    store,
    stopAfter,
    afterCheck: async (key) => {
      if (crashBeforeEvidence && stopAfter === key) {
        throw new Error("crash between chain change and evidence");
      }
      writeEvidenceKey(evidencePath, chainDir, key);
    },
    afterRollback,
  });
  if (!stopAfter) {
    writeEvidence(evidencePath, readChain(chainDir));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
