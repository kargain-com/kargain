/**
 * Harness Postgres ownership: STARTED flag before create so readiness
 * timeout still removes the container. Fake docker on PATH.
 * Owner: scripts/lib/harness-postgres.sh + svm-ingest / e2e harnesses.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INGEST = path.join(ROOT, "scripts/svm-ingest-local.sh");

describe("harness postgres teardown policy", () => {
  it("readiness timeout removes the container (fake docker)", () => {
    const work = fs.mkdtempSync(
      path.join(os.tmpdir(), "kargain-harness-pg-teardown-"),
    );
    const bin = path.join(work, "bin");
    const log = path.join(work, "docker.log");
    fs.mkdirSync(bin);
    const name = `kargain-fake-pg-${process.pid}`;

    // Minimal docker stub: run succeeds; exec (readiness) always fails; record argv.
    const fakeDocker = path.join(bin, "docker");
    fs.writeFileSync(
      fakeDocker,
      `#!/usr/bin/env bash
set -euo pipefail
LOG=${JSON.stringify(log)}
echo "$@" >> "$LOG"
cmd="\${1:-}"
case "$cmd" in
  rm) exit 0 ;;
  run) exit 0 ;;
  exec) exit 1 ;;
  logs) exit 0 ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      KARGAIN_SVM_INGEST_PG_NAME: name,
      KARGAIN_HARNESS_PG_READY_ATTEMPTS: "1",
    };
    const r = spawnSync("bash", [INGEST], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });

    assert.notEqual(r.status, 0, `expected non-zero exit; stderr=${r.stderr}`);
    assert.ok(fs.existsSync(log), "fake docker must have been invoked");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.ok(
      lines.some((l) => /\brun\b/.test(l) && l.includes(name)),
      `expected docker run … ${name}; log=\n${lines.join("\n")}`,
    );
    assert.ok(
      lines.some((l) => /^rm\b/.test(l) && /-v\b/.test(l) && l.includes(name)),
      `expected docker rm -f -v ${name} after failed readiness; log=\n${lines.join("\n")}`,
    );

    fs.rmSync(work, { recursive: true, force: true });
  });

  it("e2e, svm-ingest and metadata-capture set STARTED before harness_postgres_start", () => {
    for (const rel of [
      "scripts/e2e-local.sh",
      "scripts/svm-ingest-local.sh",
      "scripts/metadata-capture-harness.sh",
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const started =
        rel.includes("e2e") ? /STARTED_E2E_PG=1/ : /STARTED_PG=1/;
      const startIdx = src.search(started);
      const callIdx = src.indexOf("harness_postgres_start");
      assert.ok(startIdx >= 0, `${rel}: missing STARTED=1`);
      assert.ok(callIdx >= 0, `${rel}: missing harness_postgres_start`);
      assert.ok(
        startIdx < callIdx,
        `${rel}: STARTED=1 must precede harness_postgres_start`,
      );
    }
  });
});
