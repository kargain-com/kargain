/**
 * ADR 0021 §b — lastMetadataChangeAt is written only through uriBecameCurrentAt.
 * Writer surfaces: EVM handlers, verifier lifecycle, SVM projection, trust-fields.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { POLICY_SCAN_ROOT } from "./policy-scan-helpers.ts";

const OWNER = "lib/metadata/uri-became-current.ts";

/** Product/indexer modules that may assign the column — only via the owner. */
const WRITER_REL_PATHS = [
  "src/index.ts",
  "src/lib/ponder-verifier-lifecycle.ts",
  "lib/svm/passport-entity-projection.ts",
  "lib/passport/trust-fields.ts",
  "lib/passport/passport-uri-current.ts",
  "scripts/lib/metadata-replay-plant-overlay.ts",
] as const;

/**
 * A `lastMetadataChangeAt` write whose RHS is not `uriBecameCurrentAt(...)`,
 * not the uninitialized default `0n`, and not a previous-row snapshot copy
 * (`existing.lastMetadataChangeAt` / `row.lastMetadataChangeAt`).
 */
export function directUriTimeWriteViolation(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const re = /lastMetadataChangeAt\s*[:=]\s*([^,\n};]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const rhs = m[1]!.trim();
    if (rhs === "0n") continue;
    // Type annotation on VerifierRow / similar.
    if (rhs === "bigint") continue;
    if (/^uriBecameCurrentAt\s*\(/.test(rhs)) continue;
    // Previous snapshot for the URI builders — not a time stamp write.
    if (/\.lastMetadataChangeAt\s*$/.test(rhs)) continue;
    return true;
  }
  return false;
}

describe("uri-became-current owner policy (ADR 0021)", () => {
  it("owner exports uriBecameCurrentAt", () => {
    const src = readFileSync(join(POLICY_SCAN_ROOT, OWNER), "utf8");
    assert.match(src, /export function uriBecameCurrentAt/);
  });

  it("trust-fields no longer assign lastMetadataChangeAt", () => {
    const src = readFileSync(
      join(POLICY_SCAN_ROOT, "lib/passport/trust-fields.ts"),
      "utf8",
    );
    assert.equal(
      /lastMetadataChangeAt/.test(src),
      false,
      "trust-fields must not set URI-current time",
    );
  });

  it("live writer modules assign the column only via uriBecameCurrentAt or 0n", () => {
    for (const rel of WRITER_REL_PATHS) {
      if (rel === "lib/passport/trust-fields.ts") continue;
      const src = readFileSync(join(POLICY_SCAN_ROOT, rel), "utf8");
      assert.equal(
        directUriTimeWriteViolation(src),
        false,
        `${rel}: direct lastMetadataChangeAt write`,
      );
    }
  });

  it("planted direct write in a handler is red", () => {
    const planted = `
ponder.on("KarProPass:ProfileUpdated", async ({ event, context }) => {
  await context.db.update(verifier, { id }).set({
    metadataURI: event.args.metadataURI,
    lastMetadataChangeAt: event.block.timestamp,
  });
});
`;
    assert.equal(directUriTimeWriteViolation(planted), true);
  });

  it("uriBecameCurrentAt assignment is green", () => {
    const clean = `
await context.db.update(passport, { id: tokenId }).set({
  tokenUri: uri,
  lastMetadataChangeAt: uriBecameCurrentAt(existing?.tokenUri ?? null, existing?.lastMetadataChangeAt ?? 0n, uri, ts),
});
`;
    assert.equal(directUriTimeWriteViolation(clean), false);
  });
});
