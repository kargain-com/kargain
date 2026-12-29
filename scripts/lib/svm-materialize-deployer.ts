/**
 * Materialize SOLANA_DEPLOYER_PRIVATE_KEY to a 0600 JSON keypair file.
 * Never logs the secret.
 */

import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { resolveSolanaDeployerPrivateKey } from "./svm-deploy-plan.js";
import { killTrackedSolanaCli } from "./svm-solana-cli.js";

const require = createRequire(import.meta.url);

function pnpmPackageDir(prefix: string): string {
  const root = join(process.cwd(), "node_modules/.pnpm");
  const hits = readdirSync(root)
    .filter((d) => d.startsWith(prefix))
    .sort();
  const hit = hits.at(-1);
  if (hit == null) throw new Error(`${prefix} not found`);
  return join(root, hit, "node_modules");
}

function loadBs58(): {
  decode: (s: string) => Uint8Array | number[];
  encode: (b: Uint8Array) => string;
} {
  const raw = require(join(pnpmPackageDir("bs58@"), "bs58")) as {
    decode?: (s: string) => Uint8Array | number[];
    encode?: (b: Uint8Array) => string;
    default?: {
      decode: (s: string) => Uint8Array | number[];
      encode: (b: Uint8Array) => string;
    };
  };
  const loaded = typeof raw.decode === "function" ? raw : raw.default;
  if (loaded == null || typeof loaded.decode !== "function" || typeof loaded.encode !== "function") {
    throw new Error("bs58 decode/encode missing");
  }
  return {
    decode: loaded.decode,
    encode: loaded.encode,
  };
}

/** Encode bytes with the repository bs58 loader. */
export function encodeBytesBase58(bytes: Uint8Array): string {
  return loadBs58().encode(bytes);
}

function loadKeypair(): {
  Keypair: {
    fromSecretKey: (s: Uint8Array) => {
      publicKey: { toBase58: () => string };
      secretKey: Uint8Array;
    };
    fromSeed: (s: Uint8Array) => {
      publicKey: { toBase58: () => string };
      secretKey: Uint8Array;
    };
  };
} {
  return require(
    join(pnpmPackageDir("@solana+web3.js@1.98.4"), "@solana/web3.js"),
  );
}

export type MaterializedDeployer = {
  pubkey: string;
  keypairPath: string;
  workDir: string;
};

/**
 * Derive deployer pubkey from SOLANA_DEPLOYER_PRIVATE_KEY without writing a file.
 */
export function solanaDeployerPubkeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secret = resolveSolanaDeployerPrivateKey(env);
  const bs58 = loadBs58();
  const { Keypair } = loadKeypair();
  let raw: Uint8Array;
  try {
    const decoded = bs58.decode(secret);
    raw = decoded instanceof Uint8Array ? decoded : Uint8Array.from(decoded);
  } catch {
    throw new Error("SOLANA_DEPLOYER_PRIVATE_KEY is not valid base58");
  }
  const kp =
    raw.length === 64
      ? Keypair.fromSecretKey(raw)
      : raw.length === 32
        ? Keypair.fromSeed(raw)
        : null;
  if (!kp) {
    throw new Error(
      `SOLANA_DEPLOYER_PRIVATE_KEY length ${raw.length} (want 64-byte secret or 32-byte seed)`,
    );
  }
  return kp.publicKey.toBase58();
}

/** Write deployer keypair under a fresh 0700 work dir. Caller must shred workDir. */
export function materializeSolanaDeployer(
  env: NodeJS.ProcessEnv = process.env,
): MaterializedDeployer {
  const secret = resolveSolanaDeployerPrivateKey(env);
  const bs58 = loadBs58();
  const { Keypair } = loadKeypair();
  let raw: Uint8Array;
  try {
    const decoded = bs58.decode(secret);
    raw = decoded instanceof Uint8Array ? decoded : Uint8Array.from(decoded);
  } catch {
    throw new Error("SOLANA_DEPLOYER_PRIVATE_KEY is not valid base58");
  }
  const kp =
    raw.length === 64
      ? Keypair.fromSecretKey(raw)
      : raw.length === 32
        ? Keypair.fromSeed(raw)
        : null;
  if (!kp) {
    throw new Error(
      `SOLANA_DEPLOYER_PRIVATE_KEY length ${raw.length} (want 64-byte secret or 32-byte seed)`,
    );
  }
  const workDir = join(
    tmpdir(),
    `kargain-svm-deploy-${randomBytes(8).toString("hex")}`,
  );
  mkdirSync(workDir, { mode: 0o700 });
  const keypairPath = join(workDir, "deployer.json");
  writeFileSync(keypairPath, JSON.stringify(Array.from(kp.secretKey)), {
    mode: 0o600,
  });
  return { pubkey: kp.publicKey.toBase58(), keypairPath, workDir };
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Materialize, run `fn`, and delete the work dir on every exit, including signals. */
export async function withMaterializedSolanaDeployer<T>(
  fn: (mat: MaterializedDeployer) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const mat = materializeSolanaDeployer(env);
  const shred = () => {
    rmSync(mat.workDir, { recursive: true, force: true });
  };
  const onStop = (signal: (typeof STOP_SIGNALS)[number]) => {
    killTrackedSolanaCli();
    shred();
    const code = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
    process.exit(code);
  };
  process.on("exit", shred);
  for (const signal of STOP_SIGNALS) {
    process.on(signal, onStop);
  }
  try {
    return await fn(mat);
  } finally {
    shred();
    process.off("exit", shred);
    for (const signal of STOP_SIGNALS) {
      process.off(signal, onStop);
    }
  }
}
