/**
 * Read-only: evidence `programs.*.upgradeAuthority` ≡ on-chain ProgramData
 * Authority for every listed program with a programId. Incomplete commercial
 * census is reported on the summary line — not a refusal (ingest owns that gate).
 * Uses JSON-RPC getAccountInfo only — no Solana CLI default key.
 *
 *   pnpm verify:svm-authority
 *   pnpm verify:svm-authority -- --eid=40168
 */
import { config as loadEnv } from "dotenv";

import {
  programDataAddressFromProgramAccount,
  upgradeAuthorityFromProgramDataAccount,
} from "./lib/assert-svm-binary-identity.js";
import {
  assertSvmUpgradeAuthority,
  formatSvmAuthorityFailure,
  formatSvmAuthoritySuccessLines,
} from "./lib/assert-svm-upgrade-authority.js";
import {
  requireSvmDevnetEvidence,
  svmDevnetEvidencePath,
} from "./lib/load-deployment.js";
import { resolveIngestSolanaRpcUrl } from "../lib/svm/ingest-config.js";
import {
  isSolanaRpcUnreachableError,
  postSolanaJsonRpc,
} from "../lib/svm/solana-json-rpc.js";
import { maskBase58Id } from "./lib/svm-upgrade-in-place-preflight.js";

loadEnv({ path: ".env.local" });
loadEnv();

const RPC_TIMEOUT_MS = 7_000;
const TOOLING_RPC_ROLE = "tooling_rpc";

function parseEid(argv: string[]): number {
  for (const a of argv) {
    const m = /^--eid=(\d+)$/.exec(a);
    if (m) return Number(m[1]);
  }
  return 40168;
}

type AccountInfoResult = {
  value: {
    data: [string, string];
    owner: string;
  } | null;
};

async function getAccountData(rpcUrl: string, address: string): Promise<Uint8Array> {
  const result = await postSolanaJsonRpc<AccountInfoResult>(
    rpcUrl,
    "getAccountInfo",
    [address, { encoding: "base64", commitment: "confirmed" }],
    RPC_TIMEOUT_MS,
  );
  if (result.value == null) {
    throw new Error(`account absent on-chain (${maskBase58Id(address)})`);
  }
  const [b64, encoding] = result.value.data;
  if (encoding !== "base64" || typeof b64 !== "string") {
    throw new Error(`getAccountInfo unexpected encoding for ${maskBase58Id(address)}`);
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function fetchAuthority(rpcUrl: string, programId: string): Promise<string | null> {
  const programData = programDataAddressFromProgramAccount(
    await getAccountData(rpcUrl, programId),
  );
  if (!programData.ok) {
    throw new Error(programData.message);
  }
  const parsed = upgradeAuthorityFromProgramDataAccount(
    await getAccountData(rpcUrl, programData.programDataAddress),
  );
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  return parsed.authority;
}

async function main() {
  const eid = parseEid(process.argv.slice(2));
  const rpc = resolveIngestSolanaRpcUrl();
  if (rpc == null) {
    console.error("SOLANA_RPC_URL is required for verify:svm-authority");
    process.exit(1);
  }

  let evidence;
  try {
    evidence = requireSvmDevnetEvidence(eid);
  } catch {
    console.error(`Missing ${svmDevnetEvidencePath(eid)} — evidence file required`);
    process.exit(1);
  }

  console.log(
    `SVM upgrade authority — eid ${eid} endpoint_role=${TOOLING_RPC_ROLE} ` +
      `evidence=${svmDevnetEvidencePath(eid)} (JSON-RPC getAccountInfo only; no keypair)`,
  );

  const result = await assertSvmUpgradeAuthority(evidence, (programId) =>
    fetchAuthority(rpc, programId),
  );

  if (!result.ok) {
    console.error(formatSvmAuthorityFailure(result));
    process.exit(1);
  }

  for (const line of formatSvmAuthoritySuccessLines(result, evidence)) {
    console.log(line);
  }
  console.log("\nAuthority evidence intact.");
}

main().catch((err) => {
  if (isSolanaRpcUnreachableError(err)) {
    console.error("verify:svm-authority RPC unreachable");
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
