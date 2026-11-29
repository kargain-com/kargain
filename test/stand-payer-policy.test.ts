/**
 * Live stand fee-payer path: sole owner standPayerKeypairPath.
 * Absence of SOLANA_KEYPAIR is always red; harness always creates the payer
 * (ignores any pre-set value); owner never falls back to a default wallet path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { standPayerKeypairPath } from "../svm/stand/stand-artifact-bindings.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_STAND = path.join(ROOT, "svm/stand/run-stand.sh");
const STAND_ARTIFACT = path.join(
  ROOT,
  "svm/stand/stand-artifact-bindings.ts",
);

describe("stand payer policy", () => {
  it("absence of SOLANA_KEYPAIR is always red", () => {
    const prevLive = process.env.KARGAIN_SVM_STAND_LIVE;
    const prevKey = process.env.SOLANA_KEYPAIR;
    try {
      delete process.env.SOLANA_KEYPAIR;
      delete process.env.KARGAIN_SVM_STAND_LIVE;
      assert.throws(() => standPayerKeypairPath(), /SOLANA_KEYPAIR is required/);

      process.env.KARGAIN_SVM_STAND_LIVE = "1";
      assert.throws(() => standPayerKeypairPath(), /SOLANA_KEYPAIR is required/);

      process.env.SOLANA_KEYPAIR = "";
      assert.throws(() => standPayerKeypairPath(), /SOLANA_KEYPAIR is required/);
    } finally {
      if (prevLive === undefined) delete process.env.KARGAIN_SVM_STAND_LIVE;
      else process.env.KARGAIN_SVM_STAND_LIVE = prevLive;
      if (prevKey === undefined) delete process.env.SOLANA_KEYPAIR;
      else process.env.SOLANA_KEYPAIR = prevKey;
    }
  });

  it("SOLANA_KEYPAIR is the only path when set", () => {
    const prevKey = process.env.SOLANA_KEYPAIR;
    const tmp = path.join(
      os.tmpdir(),
      `kargain-stand-payer-test-${process.pid}.json`,
    );
    try {
      process.env.SOLANA_KEYPAIR = tmp;
      assert.equal(standPayerKeypairPath(), tmp);
    } finally {
      if (prevKey === undefined) delete process.env.SOLANA_KEYPAIR;
      else process.env.SOLANA_KEYPAIR = prevKey;
    }
  });

  it("owner has no default-wallet / LIVE branch", () => {
    const src = fs.readFileSync(STAND_ARTIFACT, "utf8");
    assert.doesNotMatch(
      src,
      /\.config\/solana\/id\.json/,
      "owner must not fall back to developer id.json",
    );
    // No LIVE-gated alternative path inside standPayerKeypairPath body.
    const fn = src.slice(
      src.indexOf("export function standPayerKeypairPath"),
      src.indexOf("\nfunction deployDir"),
    );
    assert.doesNotMatch(fn, /KARGAIN_SVM_STAND_LIVE/);
  });

  it("run-stand.sh always creates ephemeral payer (ignores pre-set)", () => {
    const src = fs.readFileSync(RUN_STAND, "utf8");
    assert.match(src, /ensure_live_payer/);
    assert.match(src, /solana-keygen new/);
    assert.match(src, /export SOLANA_KEYPAIR=/);
    assert.doesNotMatch(
      src,
      /\.config\/solana\/id\.json/,
      "harness must not hard-code developer id.json",
    );
    // Must not early-return when SOLANA_KEYPAIR is already set.
    const fnStart = src.indexOf("ensure_live_payer() {");
    const fnEnd = src.indexOf("\n}", fnStart);
    assert.ok(fnStart >= 0 && fnEnd > fnStart);
    const body = src.slice(fnStart, fnEnd);
    assert.doesNotMatch(
      body,
      /if \[\[ -n "\$\{SOLANA_KEYPAIR/,
      "ensure_live_payer must not reuse a pre-set SOLANA_KEYPAIR",
    );
  });
});
