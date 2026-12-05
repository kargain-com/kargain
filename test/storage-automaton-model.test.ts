import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const automatonPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers/storage-automaton.mjs",
);

describe("storage automaton model (tracked port)", () => {
  it("design green and 12/12 planted defects red", () => {
    const r = spawnSync(process.execPath, [automatonPath], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /0 failing/);
    assert.match(r.stdout, /mutants killed: 12\/12/);
  });
});
