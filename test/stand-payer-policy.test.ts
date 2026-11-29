/**
 * Live stand fee-payer path: sole owner standPayerKeypairPath.
 * LIVE=1 without SOLANA_KEYPAIR is red (harness must create the keypair).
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

describe("stand payer policy", () => {
  it("LIVE=1 without SOLANA_KEYPAIR refuses", () => {
    const prevLive = process.env.KARGAIN_SVM_STAND_LIVE;
    const prevKey = process.env.SOLANA_KEYPAIR;
    try {
      process.env.KARGAIN_SVM_STAND_LIVE = "1";
      delete process.env.SOLANA_KEYPAIR;
      assert.throws(
        () => standPayerKeypairPath(),
        /requires SOLANA_KEYPAIR/,
      );
    } finally {
      if (prevLive === undefined) delete process.env.KARGAIN_SVM_STAND_LIVE;
      else process.env.KARGAIN_SVM_STAND_LIVE = prevLive;
      if (prevKey === undefined) delete process.env.SOLANA_KEYPAIR;
      else process.env.SOLANA_KEYPAIR = prevKey;
    }
  });

  it("SOLANA_KEYPAIR wins when set", () => {
    const prevLive = process.env.KARGAIN_SVM_STAND_LIVE;
    const prevKey = process.env.SOLANA_KEYPAIR;
    const tmp = path.join(os.tmpdir(), `kargain-stand-payer-test-${process.pid}.json`);
    try {
      process.env.KARGAIN_SVM_STAND_LIVE = "1";
      process.env.SOLANA_KEYPAIR = tmp;
      assert.equal(standPayerKeypairPath(), tmp);
    } finally {
      if (prevLive === undefined) delete process.env.KARGAIN_SVM_STAND_LIVE;
      else process.env.KARGAIN_SVM_STAND_LIVE = prevLive;
      if (prevKey === undefined) delete process.env.SOLANA_KEYPAIR;
      else process.env.SOLANA_KEYPAIR = prevKey;
    }
  });

  it("run-stand.sh creates ephemeral payer (ensure_live_payer)", () => {
    const src = fs.readFileSync(RUN_STAND, "utf8");
    assert.match(src, /ensure_live_payer/);
    assert.match(src, /solana-keygen new/);
    assert.match(src, /export SOLANA_KEYPAIR=/);
    assert.doesNotMatch(
      src,
      /\.config\/solana\/id\.json/,
      "harness must not hard-code developer id.json",
    );
  });
});
