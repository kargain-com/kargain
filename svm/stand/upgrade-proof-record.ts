/**
 * Stand upgrade proof helpers: seed evidence, compare the record to chain
 * dumps, export a throwaway deployer secret as base58 without logging it.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { requireSvmCommercialActive } from "../../lib/web3/commercial-active.ts";
import { namespaceFromLayerZeroEid } from "../../lib/web3/kargain-namespace.ts";
import { SVM_COMMERCIAL_PROGRAM_CENSUS } from "../../lib/svm/ingest-config.ts";
import { mergeAndWriteSvmDevnetEvidence } from "../../scripts/lib/svm-devnet-evidence-write.ts";
import { artifactDigestFromSo } from "../../scripts/lib/svm-devnet-evidence-write.ts";

const require = createRequire(import.meta.url);

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) {
    throw new Error(`missing ${name}`);
  }
  return process.argv[i + 1]!;
}

function loadBs58(): { encode: (b: Uint8Array) => string } {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const root = join(process.cwd(), "node_modules/.pnpm");
  const hit = readdirSync(root)
    .filter((d) => d.startsWith("bs58@"))
    .sort()
    .at(-1);
  if (hit == null) throw new Error("bs58 not found");
  const loaded = require(join(root, hit, "node_modules/bs58")) as {
    encode?: (b: Uint8Array) => string;
    default?: { encode: (b: Uint8Array) => string };
  };
  const bs58 = loaded.encode != null ? loaded : loaded.default;
  if (bs58?.encode == null) throw new Error("bs58 encode missing");
  return bs58;
}

function registryIds(): Record<string, string> {
  const stack = requireSvmCommercialActive(namespaceFromLayerZeroEid(40168));
  const out: Record<string, string> = {};
  for (const row of SVM_COMMERCIAL_PROGRAM_CENSUS) {
    const id = stack[row.stackField];
    if (typeof id !== "string" || id.trim() === "") {
      throw new Error(`registry missing ${row.evidenceKey}`);
    }
    out[row.evidenceKey] = id;
  }
  return out;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function seed(args: {
  evidencePath: string;
  previousDir: string;
  authority: string;
  gitHead: string;
}): void {
  const ids = registryIds();
  const programs: Record<
    string,
    {
      programId: string;
      soSha256: string;
      soBytes: number;
      sourceGitHead: string;
      upgradeAuthority: string;
      deploySlot: number;
    }
  > = {};
  for (const key of Object.keys(ids)) {
    const so = join(args.previousDir, `${key}.so`);
    const digest = artifactDigestFromSo(so);
    programs[key] = {
      programId: ids[key]!,
      soSha256: digest.soSha256,
      soBytes: digest.soBytes,
      sourceGitHead: args.gitHead,
      upgradeAuthority: args.authority,
      deploySlot: 0,
    };
  }
  mergeAndWriteSvmDevnetEvidence(args.evidencePath, {
    caller: "stand-upgrade-proof",
    prior: null,
    identity: {
      cluster: "local-stand",
      eid: 40168,
    },
    programs,
  });
}

function recordEqualsChain(args: {
  evidencePath: string;
  dumpDir: string;
}): void {
  if (!existsSync(args.evidencePath)) {
    throw new Error(`evidence missing ${args.evidencePath}`);
  }
  const evidence = JSON.parse(readFileSync(args.evidencePath, "utf8")) as {
    programs: Record<string, { soSha256?: string; soBytes?: number }>;
  };
  for (const row of SVM_COMMERCIAL_PROGRAM_CENSUS) {
    const rec = evidence.programs[row.evidenceKey];
    if (rec?.soSha256 == null || rec.soBytes == null) {
      throw new Error(`evidence missing digest for ${row.evidenceKey}`);
    }
    const dump = readFileSync(join(args.dumpDir, `${row.evidenceKey}.so`));
    if (dump.byteLength < rec.soBytes) {
      throw new Error(`${row.evidenceKey} dump shorter than evidence soBytes`);
    }
    const measured = createHash("sha256").update(dump.subarray(0, rec.soBytes)).digest("hex");
    if (measured !== rec.soSha256) {
      throw new Error(
        `${row.evidenceKey} record ${rec.soSha256} ≠ chain ${measured}`,
      );
    }
  }
}

function main(): void {
  const cmd = process.argv[2];
  if (cmd === "ids") {
    process.stdout.write(`${JSON.stringify(registryIds())}\n`);
    return;
  }
  if (cmd === "secret-base58") {
    const kp = JSON.parse(readFileSync(arg("--keypair"), "utf8")) as number[];
    process.stdout.write(loadBs58().encode(Uint8Array.from(kp)));
    return;
  }
  if (cmd === "sha256") {
    process.stdout.write(`${sha256File(arg("--file"))}\n`);
    return;
  }
  if (cmd === "seed") {
    seed({
      evidencePath: arg("--evidence"),
      previousDir: arg("--previous-dir"),
      authority: arg("--authority"),
      gitHead: arg("--git-head"),
    });
    return;
  }
  if (cmd === "equals-chain") {
    recordEqualsChain({
      evidencePath: arg("--evidence"),
      dumpDir: arg("--dump-dir"),
    });
    console.log("record equals chain");
    return;
  }
  throw new Error("usage: upgrade-proof-record.ts ids|secret-base58|sha256|seed|equals-chain");
}

main();
