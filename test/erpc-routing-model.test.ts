import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const modelPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers/erpc-routing-model.mjs",
);

describe("eRPC routing model (ADR 0022)", () => {
  it("design green and 6/6 planted defects red", () => {
    const r = spawnSync(process.execPath, [modelPath], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /0 failing/);
    assert.match(r.stdout, /mutants killed: 6\/6/);
  });
});
