/**
 * Durable previous-binary store for ADR 0026 §f. Saved once, outside temporary
 * folders. A later run never replaces the files.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  SIX_PROGRAM_ORDER,
  type PreviousBinaryStore,
  type SixProgramKey,
  type UpgradeProgramSnapshot,
} from "./svm-six-program-upgrade.ts";

type IndexRow = {
  programId: string;
  digest: string;
  capacityBytes: number;
  soBytes: number;
};

type IndexFile = {
  programs: Record<string, IndexRow>;
};

export function createDirectoryPreviousStore(dir: string): PreviousBinaryStore {
  const indexPath = join(dir, "index.json");

  function elfPath(key: SixProgramKey): string {
    return join(dir, `${key}.so`);
  }

  return {
    async load() {
      if (!existsSync(indexPath)) return null;
      const index = JSON.parse(readFileSync(indexPath, "utf8")) as IndexFile;
      const out = new Map<SixProgramKey, UpgradeProgramSnapshot>();
      for (const key of SIX_PROGRAM_ORDER) {
        const row = index.programs[key];
        if (row == null) {
          throw new Error(`svm-six-program-upgrade-store: index missing ${key}`);
        }
        const elf = readFileSync(elfPath(key));
        if (elf.byteLength !== row.soBytes) {
          throw new Error(`svm-six-program-upgrade-store: ${key} saved length changed`);
        }
        out.set(key, {
          programId: row.programId,
          digest: row.digest,
          capacityBytes: row.capacityBytes,
          previousElf: Uint8Array.from(elf),
        });
      }
      return out;
    },
    async saveOnce(previous) {
      if (existsSync(indexPath)) {
        throw new Error("svm-six-program-upgrade-store: previous binaries already saved");
      }
      mkdirSync(dir, { recursive: true });
      const programs: Record<string, IndexRow> = {};
      for (const key of SIX_PROGRAM_ORDER) {
        const row = previous.get(key);
        if (row == null) {
          throw new Error(`svm-six-program-upgrade-store: missing ${key}`);
        }
        writeFileSync(elfPath(key), row.previousElf);
        programs[key] = {
          programId: row.programId,
          digest: row.digest,
          capacityBytes: row.capacityBytes,
          soBytes: row.previousElf.byteLength,
        };
      }
      writeFileSync(indexPath, `${JSON.stringify({ programs }, null, 2)}\n`);
    },
  };
}
