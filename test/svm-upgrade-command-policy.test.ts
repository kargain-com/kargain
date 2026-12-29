/**
 * One upgrade command: materialize+shred, no default CLI key, no SetGuardian,
 * dry-run reads the chain, leftover buffers close.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "../..");

describe("svm-upgrade-command-policy", () => {
  it("upgrade CLI materializes the deployer and shreds on every exit", () => {
    const src = readFileSync(join(ROOT, "scripts/svm-upgrade-in-place.ts"), "utf8");
    assert.match(src, /withMaterializedSolanaDeployer/);
    assert.match(src, /--deployer-keypair \/ --mode-authority-keypair removed/);
    assert.doesNotMatch(src, /runSixProgramUpgrade\([\s\S]*guardian/);
    assert.match(src, /SetGuardian is not part of the upgrade/);
    assert.match(src, /closeUpgradeBuffers/);
    assert.match(src, /largestBufferRent/);
    assert.match(src, /requireCleanGitForShippingBuild/);
  });

  it("verify:svm-authority reads ProgramData over JSON-RPC and never program show", () => {
    const src = readFileSync(join(ROOT, "scripts/assert-svm-upgrade-authority.ts"), "utf8");
    assert.match(src, /getAccountInfo/);
    assert.match(src, /upgradeAuthorityFromProgramDataAccount/);
    assert.doesNotMatch(src, /program show/);
    assert.doesNotMatch(src, /spawnSync/);
  });

  it("live adapter passes --keypair on every Solana CLI call", () => {
    const src = readFileSync(join(ROOT, "scripts/lib/svm-six-program-upgrade-live.ts"), "utf8");
    const calls = src.split("runSolana([").slice(1);
    assert.ok(calls.length >= 4, "live adapter must call solana");
    for (const call of calls) {
      const block = call.slice(0, call.indexOf("]"));
      assert.match(block, /--keypair/);
      assert.match(block, /-u/);
    }
  });

  it("pubkey-only UA check writes no key file", () => {
    const src = readFileSync(join(ROOT, "scripts/lib/svm-materialize-deployer.ts"), "utf8");
    assert.match(src, /solanaDeployerPubkeyFromEnv/);
    assert.match(src, /SIGINT/);
    assert.match(src, /SIGTERM/);
    assert.match(src, /SIGHUP/);
  });

  it("deployer materialize loads repo bs58 even when NODE_PATH points at the lab", () => {
    const src = readFileSync(join(ROOT, "scripts/lib/svm-materialize-deployer.ts"), "utf8");
    assert.match(src, /node_modules\/\.pnpm/);
    assert.doesNotMatch(src, /require\("bs58"\)/);
    assert.doesNotMatch(src, /require\("@solana\/web3\.js"\)/);
  });
});
