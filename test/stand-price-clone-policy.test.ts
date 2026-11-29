/**
 * Stand price accounts: fixture default; opt-in clone failure is red.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "svm/stand/prepare-price-accounts.sh");

describe("stand price clone policy", () => {
  it("default path writes fixture without network", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kargain-price-"));
    const boot = path.join(dir, "boot.json");
    try {
      const r = spawnSync("bash", [SCRIPT, dir, boot], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, KARGAIN_SVM_STAND_PRICE_CLONE: "" },
      });
      assert.equal(r.status, 0, r.stderr);
      const bootJson = JSON.parse(readFileSync(boot, "utf8")) as {
        path: string;
      };
      assert.equal(bootJson.path, "fixture");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("constructed: failed opt-in clone is red (no fixture fallback)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kargain-price-clone-"));
    const boot = path.join(dir, "boot.json");
    try {
      const r = spawnSync("bash", [SCRIPT, dir, boot], {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          KARGAIN_SVM_STAND_PRICE_CLONE: "1",
          // Force the clone RPC to a closed port so opt-in fails closed.
          SOLANA_RPC_URL: "http://127.0.0.1:9",
        },
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /KARGAIN_SVM_STAND_PRICE_CLONE=1/);
      assert.match(r.stderr, /Devnet clone failed|clone owner mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
