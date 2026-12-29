/**
 * Pair-init staking+pass and SetStakingProgram on the live passport.
 * Program ids from COMMERCIAL_ACTIVE. Deployer key is materialized and shredded.
 *
 *   pnpm svm:s5-init -- --rpc <url>
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { requireSvmCommercialActive } from "../lib/web3/commercial-active.ts";
import { namespaceFromLayerZeroEid } from "../lib/web3/kargain-namespace.ts";
import {
  testnetMinStakeFloorLamports,
  testnetMinStakeLamports,
  testnetMinStakePinRecord,
} from "../lib/web3/min-stake-sol.ts";
import { assertSolanaUpgradeAuthorityMatchesDeployer } from "./lib/svm-deploy-plan.ts";
import { mergeAndWriteSvmDevnetEvidence } from "./lib/svm-devnet-evidence-write.js";
import { withMaterializedSolanaDeployer } from "./lib/svm-materialize-deployer.ts";
import { requireDeployArtifact } from "./lib/svm-deploy-artifact.ts";
import { artifactDigestFromSo } from "./lib/svm-devnet-evidence-write.js";

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../svm/lab/package.json"));
try {
  require("dotenv").config({ path: ".env.local" });
} catch {
  /* optional */
}
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} = require("@solana/web3.js") as typeof import("@solana/web3.js");

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${name}`);
  return process.argv[i + 1]!;
}

function loadKp(p: string): InstanceType<typeof Keypair> {
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function pda(seeds: Buffer[], programId: InstanceType<typeof PublicKey>) {
  return PublicKey.findProgramAddressSync(seeds, programId);
}

function encodeU64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n, 0);
  return b;
}

async function main() {
  const rpc = arg("--rpc");
  const evidencePath = process.argv.includes("--evidence")
    ? arg("--evidence")
    : "deployments/svm-40168.json";
  const stack = requireSvmCommercialActive(namespaceFromLayerZeroEid(40168));

  await withMaterializedSolanaDeployer(async (mat) => {
    const deployer = loadKp(mat.keypairPath);
    const deployerPub = deployer.publicKey.toBase58();
    assertSolanaUpgradeAuthorityMatchesDeployer(deployerPub);

    const stakingId = new PublicKey(stack.karProStaking);
    const passId = new PublicKey(stack.karProPass);
    const passportId = new PublicKey(stack.karPassport);
    const connection = new Connection(rpc, "confirmed");
    const CONFIG = Buffer.from("config");
    const [stakingConfig] = pda([CONFIG], stakingId);
    const [passConfig] = pda([CONFIG], passId);
    const [passportConfig] = pda([CONFIG], passportId);

    const minLamports = testnetMinStakeLamports();
    const floorLamports = testnetMinStakeFloorLamports();
    const unbondSecs = 2n;

    const send = async (
      ixs: InstanceType<typeof TransactionInstruction>[],
      label: string,
    ) => {
      const tx = new Transaction().add(...ixs);
      const sig = await sendAndConfirmTransaction(connection, tx, [deployer], {
        commitment: "confirmed",
      });
      console.log(`  ${label} ${sig.slice(0, 12)}…`);
    };

    if (!(await connection.getAccountInfo(passConfig))) {
      await send(
        [
          new TransactionInstruction({
            programId: passId,
            keys: [
              { pubkey: passConfig, isSigner: false, isWritable: true },
              { pubkey: deployer.publicKey, isSigner: true, isWritable: true },
              { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            ],
            data: Buffer.concat([Buffer.from([0]), Buffer.from(stakingId.toBytes())]),
          }),
        ],
        "pass.Initialize",
      );
    }

    if (!(await connection.getAccountInfo(stakingConfig))) {
      await send(
        [
          new TransactionInstruction({
            programId: stakingId,
            keys: [
              { pubkey: stakingConfig, isSigner: false, isWritable: true },
              { pubkey: deployer.publicKey, isSigner: true, isWritable: true },
              { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            ],
            data: Buffer.concat([
              Buffer.from([0]),
              Buffer.from(passId.toBytes()),
              encodeU64(minLamports),
              encodeU64(floorLamports),
              encodeU64(unbondSecs),
            ]),
          }),
        ],
        "staking.Initialize",
      );
    }

    await send(
      [
        new TransactionInstruction({
          programId: passportId,
          keys: [
            { pubkey: passportConfig, isSigner: false, isWritable: true },
            { pubkey: deployer.publicKey, isSigner: true, isWritable: false },
          ],
          data: Buffer.concat([Buffer.from([10]), Buffer.from(stakingId.toBytes())]),
        }),
      ],
      "passport.SetStakingProgram",
    );

    const stakingResolved = requireDeployArtifact({
      purpose: "upgradeable_ship",
      stem: "kar_pro_staking",
    });
    const passResolved = requireDeployArtifact({
      purpose: "upgradeable_ship",
      stem: "kar_pro_pass",
    });
    if (stakingResolved.gitHead == null || passResolved.gitHead == null) {
      throw new Error("svm-s5-init: shipping gitHead missing");
    }
    const stakingDigest = artifactDigestFromSo(stakingResolved.path);
    const passDigest = artifactDigestFromSo(passResolved.path);
    const slotAtWrite = await connection.getSlot("confirmed");
    mergeAndWriteSvmDevnetEvidence(evidencePath, {
      caller: "svm-s5-init.ts",
      prior: fs.existsSync(evidencePath)
        ? (JSON.parse(fs.readFileSync(evidencePath, "utf8")) as never)
        : null,
      annotations: { minStakePin: testnetMinStakePinRecord() },
      programs: {
        kar_pro_staking: {
          programId: stakingId.toBase58(),
          deploySlot: slotAtWrite,
          upgradeAuthority: deployerPub,
          soSha256: stakingDigest.soSha256,
          soBytes: stakingDigest.soBytes,
          sourceGitHead: stakingResolved.gitHead,
        },
        kar_pro_pass: {
          programId: passId.toBase58(),
          deploySlot: slotAtWrite,
          upgradeAuthority: deployerPub,
          soSha256: passDigest.soSha256,
          soBytes: passDigest.soBytes,
          sourceGitHead: passResolved.gitHead,
        },
      },
    });
    console.log(`==> evidence written ${evidencePath}`);
    console.log("S5 init complete");
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
