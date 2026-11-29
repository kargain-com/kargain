/**
 * Stand deploy scripts must not mutate global solana CLI config.
 * Every invocation passes -u / --keypair explicitly (owner: deploy-stand-programs.sh).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { shellActiveLines } from "../lib/architecture/local-docker.ts";
import { listTrackedFiles } from "./policy-content-search.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_SET_RE = /\bsolana\s+config\s+set\b/;

function standShellScripts(): Array<{ path: string; source: string }> {
  return listTrackedFiles(ROOT, ["svm/stand/*.sh"])
    .filter((p) => p.startsWith("svm/stand/") && p.endsWith(".sh"))
    .map((rel) => ({
      path: rel,
      source: fs.readFileSync(path.join(ROOT, rel), "utf8"),
    }));
}

function activeHasConfigSet(source: string): boolean {
  return CONFIG_SET_RE.test(shellActiveLines(source).join("\n"));
}

describe("stand deploy config policy", () => {
  it("live: no svm/stand/*.sh contains solana config set", () => {
    const hits = standShellScripts().filter((f) => activeHasConfigSet(f.source));
    assert.deepEqual(
      hits.map((h) => h.path),
      [],
      "solana config set mutates global CLI state — pass -u/--keypair instead",
    );
  });

  it("constructed: planted solana config set is red then green", () => {
    const plant = {
      path: "svm/stand/planted-config.sh",
      source: '#!/bin/bash\nsolana config set --url http://127.0.0.1:8899\n',
    };
    assert.equal(activeHasConfigSet(plant.source), true);
    const liveHits = standShellScripts().filter((f) =>
      activeHasConfigSet(f.source),
    );
    assert.deepEqual(liveHits, []);
    assert.equal(activeHasConfigSet(plant.source), true);
  });

  it("deploy-stand-programs: airdrop and solana calls pass -u/--keypair; airdrop is red", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "svm/stand/deploy-stand-programs.sh"),
      "utf8",
    );
    const active = shellActiveLines(src).join("\n");
    assert.doesNotMatch(active, CONFIG_SET_RE);
    assert.match(active, /solana airdrop\b[^\n]*-u "\$RPC"/);
    assert.match(active, /solana airdrop\b[^\n]*--keypair "\$PAYER"/);
    // Airdrop must not be swallowed (`|| true`).
    assert.doesNotMatch(active, /solana airdrop[^\n]*\|\|\s*true/);
    assert.match(active, /solana balance\b[^\n]*-u "\$RPC"/);
    assert.match(src, /solana program deploy\b[\s\S]*?-u "\$RPC"/);
    assert.match(active, /solana program show\b[^\n]*-u "\$RPC"/);
    assert.match(active, /solana program show\b[^\n]*--keypair "\$PAYER"/);
  });
});
