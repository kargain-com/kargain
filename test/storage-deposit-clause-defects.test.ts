/**
 * Clause → scratch defect → failing test, for the `storage-deposit` and
 * `evm-tx-confirm` chokepoint clauses.
 *
 * For each planted defect (`test/helpers/storage-deposit-clause-defects.ts`):
 *   1. the owners and `test/storage-deposit-policy.test.ts` are copied into a
 *      scratch tree under `os.tmpdir()`, the anchored patch is applied to the
 *      copy, and `@/` imports are rewritten;
 *   2. the copied policy test runs against the copied owners, filtered to the
 *      defect's `expectedFailTest`, in a child `node --test`;
 *   3. it must go RED, in a test whose name carries `expectedFailTest` (a load
 *      error or an unrelated failure does not count);
 *   4. negative control: the same filter on the UNPATCHED scratch copy must be
 *      GREEN with at least one test run (never green over an empty set).
 *
 * The table `clause → defect → failing test` is printed at the end, and every
 * required clause must have a killed defect.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";

import {
  CLAUSE_DEFECTS,
  ROOT,
  stageClauseScratch,
  type ClauseDefect,
} from "./helpers/storage-deposit-clause-defects.ts";

const REQUIRED_CLAUSES = [
  "Web Lock",
  "intent before send",
  "finalized-only negatives",
  "submit-state clearing",
  "balance never clears",
  "pinned target",
  "net-rate / forward quote",
  "deposit confirm mapping",
] as const;

type Leaf = { ok: boolean; name: string; skipped: boolean };
type RunResult = { leaves: Leaf[]; exitCode: number | null; tail: string };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parse TAP leaf lines: `ok 3 - name`, `not ok 4 - name`. */
function parseTap(out: string): Leaf[] {
  const leaves: Leaf[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(not ok|ok) \d+ - (.*)$/.exec(line);
    if (m == null) continue;
    const raw = m[2]!;
    leaves.push({
      ok: m[1] === "ok",
      name: raw.replace(/\s+#\s.*$/, ""),
      skipped: /#\s*SKIP/i.test(raw),
    });
  }
  return leaves;
}

function runFiltered(testFile: string, nameSubstring: string): Promise<RunResult> {
  const env = { ...process.env };
  // A child must not believe it is a worker of the parent's test run.
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "--test-reporter=tap",
        `--test-name-pattern=${escapeRegExp(nameSubstring)}`,
        testFile,
      ],
      { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`scratch run timed out: ${nameSubstring}`));
    }, 240_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        leaves: parseTap(out),
        exitCode: code,
        tail: out.split("\n").slice(-40).join("\n"),
      });
    });
  });
}

async function runScratch(
  defect: ClauseDefect | null,
  nameSubstring: string,
): Promise<RunResult> {
  const scratch = stageClauseScratch(defect);
  try {
    return await runFiltered(scratch.testFile, nameSubstring);
  } finally {
    scratch.dispose();
  }
}

// Negative controls are shared per focused test.
const controls = new Map<string, Promise<RunResult>>();
function control(nameSubstring: string): Promise<RunResult> {
  let run = controls.get(nameSubstring);
  if (run == null) {
    run = runScratch(null, nameSubstring);
    controls.set(nameSubstring, run);
  }
  return run;
}

type Verdict = { failingTest: string };
const verdicts = new Map<string, Verdict>();

describe("storage-deposit clause defects — each planted defect is killed", { concurrency: 4 }, () => {
  it("defect keys are unique and every defect names a clause", () => {
    const keys = CLAUSE_DEFECTS.map((d) => d.key);
    assert.equal(new Set(keys).size, keys.length);
    for (const d of CLAUSE_DEFECTS) {
      assert.ok(d.clause.length > 0 && d.expectedFailTest.length > 0 && d.files.length > 0, d.key);
      assert.ok(d.patch.length > 0, d.key);
    }
  });

  for (const defect of CLAUSE_DEFECTS) {
    it(`${defect.clause} · ${defect.key}: red on '${defect.expectedFailTest}'`, async () => {
      const ctl = await control(defect.expectedFailTest);
      const controlRan = ctl.leaves.filter(
        (l) => !l.skipped && l.name.includes(defect.expectedFailTest),
      );
      assert.ok(
        controlRan.length > 0,
        `negative control ran no test named '${defect.expectedFailTest}'\n${ctl.tail}`,
      );
      assert.equal(
        ctl.leaves.some((l) => !l.ok),
        false,
        `negative control (unpatched scratch) must be green\n${ctl.tail}`,
      );
      assert.equal(ctl.exitCode, 0, `negative control exit code\n${ctl.tail}`);

      const red = await runScratch(defect, defect.expectedFailTest);
      const failing = red.leaves.find(
        (l) => !l.ok && !l.skipped && l.name.includes(defect.expectedFailTest),
      );
      assert.ok(
        failing != null,
        `defect '${defect.key}' was NOT killed by '${defect.expectedFailTest}'\n${red.tail}`,
      );
      assert.notEqual(red.exitCode, 0);
      verdicts.set(defect.key, { failingTest: failing.name });
    });
  }
});

describe("storage-deposit clause defects — table", () => {
  it("prints clause → defect → failing test and every required clause is killed", () => {
    const rows = CLAUSE_DEFECTS.map((d) => ({
      clause: d.clause,
      defect: d.key,
      files: d.files.map((f) => f.replace(/^lib\//, "")).join(", "),
      failing: verdicts.get(d.key)?.failingTest ?? "— NOT KILLED —",
    }));

    const w = (k: "clause" | "defect" | "files") =>
      Math.max(k.length, ...rows.map((r) => r[k].length));
    const wc = w("clause");
    const wd = w("defect");
    const wf = w("files");
    const line = (c: string, d: string, f: string, t: string) =>
      `${c.padEnd(wc)} | ${d.padEnd(wd)} | ${f.padEnd(wf)} | ${t}`;
    const out = [
      line("clause", "defect", "files", "failing test"),
      line("-".repeat(wc), "-".repeat(wd), "-".repeat(wf), "-".repeat(12)),
      ...rows.map((r) => line(r.clause, r.defect, r.files, r.failing)),
    ];
    console.log(`\n${out.join("\n")}\n`);

    for (const clause of REQUIRED_CLAUSES) {
      const defects = CLAUSE_DEFECTS.filter((d) => d.clause === clause);
      assert.ok(defects.length > 0, `no planted defect for clause '${clause}'`);
      const killed = defects.filter((d) => verdicts.has(d.key));
      assert.equal(
        killed.length,
        defects.length,
        `clause '${clause}': ${defects.length - killed.length} defect(s) survived`,
      );
    }
    for (const row of rows) {
      assert.notEqual(row.failing, "— NOT KILLED —", `${row.defect} survived`);
    }
    console.log(
      `clauses killed: ${REQUIRED_CLAUSES.length}/${REQUIRED_CLAUSES.length}; defects killed: ${verdicts.size}/${CLAUSE_DEFECTS.length}`,
    );
  });
});
