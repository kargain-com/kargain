/**
 * Policy: deploy owns eRPC ensure before writer preflight (#138).
 * Planted order defects (preflight before health; config change without
 * recreate) are red against the switch owner source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SWITCH = path.join(ROOT, "scripts/lib/ponder-deploy-switch.ts");
const SHELL = path.join(ROOT, "scripts/ponder-deploy.sh");

describe("eRPC deploy ensure policy (#138)", () => {
  it("ensureErpc is defined and called before preflight in runPonderDeploy", () => {
    const src = readFileSync(SWITCH, "utf8");
    assert.ok(src.includes("async function ensureErpc"), "ensureErpc owner missing");
    assert.match(src, /recreateErpc/);
    assert.match(src, /upErpc/);
    assert.match(src, /waitErpcHealthy/);
    assert.match(src, /erpcConfigChangeWithoutRecreate/);
    assert.match(src, /preflightBeforeErpcHealth/);

    const runStart = src.indexOf("export async function runPonderDeploy");
    assert.ok(runStart >= 0);
    const runBody = src.slice(runStart);
    const ensureCall = runBody.indexOf("await ensureErpc(run)");
    // preflight is only in deploy(), which runPonderDeploy calls after ensure.
    // A planted "preflight before ensure" would call preflight inside runPonderDeploy
    // before ensureErpc — that order is red.
    assert.ok(ensureCall >= 0, "ensureErpc must be invoked from runPonderDeploy");
    assert.ok(
      !/await world\.preflight\(\)/.test(runBody.slice(0, ensureCall)),
      "planted: preflight before eRPC ensure must be red",
    );
  });

  it("host shell ups/recreates erpc and observes running state", () => {
    const src = readFileSync(SHELL, "utf8");
    assert.match(src, /up_erpc\)/);
    assert.match(src, /up -d --no-build erpc/);
    assert.match(src, /recreate_erpc\)/);
    assert.match(src, /up -d --no-build --force-recreate erpc/);
    assert.match(src, /observe_erpc\)/);
    assert.match(src, /ps --status running -q erpc/);
    assert.match(src, /erpc_running/);
    assert.match(src, /erpc_not_running/);
    assert.doesNotMatch(src, /ps -a -q erpc/);
    assert.doesNotMatch(src, /erpc_present/);
  });

  it("ensure force-recreates only when identity differs; otherwise ups", () => {
    const src = readFileSync(SWITCH, "utf8");
    const ensureStart = src.indexOf("async function ensureErpc");
    assert.ok(ensureStart >= 0);
    const ensureFn = src.slice(
      ensureStart,
      src.indexOf("\nasync function", ensureStart + 1),
    );
    assert.match(ensureFn, /identityChanged/);
    assert.match(ensureFn, /await world\.recreateErpc\(\)/);
    assert.match(ensureFn, /await world\.upErpc\(\)/);
  });

  it("planted: config change without recreate skips recreateErpc", () => {
    const src = readFileSync(SWITCH, "utf8");
    const ensureStart = src.indexOf("async function ensureErpc");
    assert.ok(ensureStart >= 0);
    const ensureFn = src.slice(ensureStart, src.indexOf("\nasync function", ensureStart + 1));
    const plantIdx = ensureFn.indexOf("erpcConfigChangeWithoutRecreate");
    assert.ok(plantIdx >= 0, "planted flag must be consulted in ensureErpc");
    const plantBranch = ensureFn.slice(plantIdx, plantIdx + 280);
    assert.match(plantBranch, /writeAppliedErpcIdentity/);
    assert.doesNotMatch(
      plantBranch.slice(0, plantBranch.indexOf("return 0") + 10),
      /recreateErpc/,
      "planted path must skip recreateErpc",
    );
  });
});
