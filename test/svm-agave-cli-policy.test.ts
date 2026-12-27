/**
 * Agave / cargo discovery owner: build and upgrade find the pinned tools the
 * same way as the stand. Missing or unstartable tools refuse with the cause.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AGAVE_VERSION } from "../lib/architecture/agave-pin.ts";
import { assertAgaveCliReady } from "../scripts/lib/svm-agave-cli.ts";

const ROOT = join(fileURLToPath(import.meta.url), "../..");

describe("svm-agave-cli-policy", () => {
  it("build and upgrade call the Agave owner", () => {
    const build = readFileSync(join(ROOT, "scripts/svm-build-deploy-artifacts.ts"), "utf8");
    const upgrade = readFileSync(join(ROOT, "scripts/svm-upgrade-in-place.ts"), "utf8");
    const artifact = readFileSync(join(ROOT, "scripts/lib/svm-deploy-artifact.ts"), "utf8");
    assert.match(build, /assertAgaveCliReady/);
    assert.match(upgrade, /assertAgaveCliReady/);
    assert.match(artifact, /prependAgaveCliPath/);
    assert.match(artifact, /r\.error\?\.message/);
  });

  it("RED then green: missing Agave folder refuses with the start cause", () => {
    const isolated = mkdtempSync(join(tmpdir(), "kargain-agave-miss-"));
    const red = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        "import { assertAgaveCliReady } from './scripts/lib/svm-agave-cli.ts'; assertAgaveCliReady({ needBuild: false });",
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, HOME: isolated, PATH: "/usr/bin:/bin" },
      },
    );
    assert.notEqual(red.status, 0);
    const redText = `${red.stdout ?? ""}${red.stderr ?? ""}`;
    assert.match(redText, /svm-agave-cli: solana cannot start/);

    assertAgaveCliReady({ needBuild: false });
    const ver = spawnSync("solana", ["--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0);
    assert.match(`${ver.stdout}\n${ver.stderr}`, new RegExp(AGAVE_VERSION));
  });
});
