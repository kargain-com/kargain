import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("storage-upload-session", () => {
  it("passport upload module has no VM fork on paymentToken", () => {
    const src = readFileSync(
      join(process.cwd(), "lib/passport/upload-passport-metadata.ts"),
      "utf8",
    );
    assert.equal(/stack\.vm\s*===\s*"evm"[\s\S]*paymentToken/.test(src), false);
  });
});
