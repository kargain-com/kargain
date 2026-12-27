/**
 * Durable previous-binary store for ADR 0026 §f. Saved once, outside temporary
 * folders. A later run never replaces the files.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  isSixProgramKey,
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
      for (const [rawKey, row] of Object.entries(index.programs)) {
        if (!isSixProgramKey(rawKey)) {
          throw new Error(`svm-six-program-upgrade-store: unknown key ${rawKey}`);
        }
        const elf = readFileSync(elfPath(rawKey));
        if (elf.byteLength !== row.soBytes) {
          throw new Error(`svm-six-program-upgrade-store: ${rawKey} saved length changed`);
        }
        out.set(rawKey, {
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
      for (const [key, row] of previous.entries()) {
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
