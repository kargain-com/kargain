/**
 * Storage automaton, port level (ADR 0017): the REAL `ensureStorageCredit`,
 * `runStorageUploadJob` and EVM port factory, driven through their ports
 * against the simulated chain (EVM + SVM) and the simulated Turbo world.
 *
 * - Design: every scenario, crash injected after every store mutation and
 *   every external send; the next life restarts from the persisted store and
 *   the simulated world. All properties hold.
 * - Planted defects: each is a patch to a copy of the real owner in
 *   `os.tmpdir()`; the same sweep must turn red on the defect's property.
 *   The product tree has no defect switch.
 * - Negative control: the unpatched scratch copy is green, so a red run is the
 *   patch and not the copying.
 *
 * The ADR model (`storage-automaton-model.test.ts`) is separate: its mutants
 * are model results, not owner results.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createEvmStorageDepositPorts } from "@/lib/storage/storage-deposit-ports";
import { ensureStorageCredit } from "@/lib/storage/storage-deposit";
import { runStorageUploadJob } from "@/lib/storage/storage-upload";
import {
  PLANTED_DEFECTS,
  loadScratchOwners,
  type Scratch,
} from "@/test/helpers/storage-port-sim-defects";
import {
  assertNoViolations,
  ensureSvmRpcEnv,
  findRedRun,
  runScenario,
  SCENARIOS,
  sweepScenario,
  type PortOwners,
} from "@/test/helpers/storage-port-sim-harness";

const PRODUCT: PortOwners = {
  ensureStorageCredit,
  runStorageUploadJob,
  createEvmStorageDepositPorts,
};

let restoreEnv: () => void = () => {};
before(() => {
  restoreEnv = ensureSvmRpcEnv();
});
after(() => restoreEnv());

describe("storage automaton port: real owners, simulated world", () => {
  it("covers both VMs and both owners", () => {
    assert.ok(SCENARIOS.some((s) => s.vm === "evm" && s.kind === "credit"));
    assert.ok(SCENARIOS.some((s) => s.vm === "svm" && s.kind === "credit"));
    assert.ok(SCENARIOS.some((s) => s.vm === "evm" && s.kind === "job"));
    assert.ok(SCENARIOS.some((s) => s.vm === "svm" && s.kind === "job"));
  });

  for (const sc of SCENARIOS) {
    it(`design green, crash after every mutation: ${sc.name}`, async () => {
      const swept = await sweepScenario(PRODUCT, sc);
      assert.ok(swept.runs >= 2, "a sweep has a baseline and at least one crash point");
      for (const red of swept.red) assertNoViolations(red);
      const baseline = await runScenario(PRODUCT, sc, -1);
      assert.ok(baseline.mutations > 0, "the scenario mutates something to crash after");
    });
  }
});

describe("storage automaton port: planted defects are patches to a scratch copy", () => {
  const killed: Array<{ key: string; property: string; output: string }> = [];

  it("negative control: the unpatched scratch copy is green", async () => {
    const scratch = await loadScratchOwners(null);
    try {
      for (const sc of SCENARIOS) {
        assertNoViolations(await runScenario(scratch.owners, sc, -1));
      }
    } finally {
      scratch.dispose();
    }
  });

  for (const defect of PLANTED_DEFECTS) {
    it(`${defect.key} → ${defect.property}: ${defect.doc}`, async () => {
      let scratch: Scratch | null = null;
      try {
        scratch = await loadScratchOwners(defect);
        assert.ok(
          !path.resolve(scratch.dir).startsWith(process.cwd()),
          "scratch copies live outside the repository",
        );
        const hit = await findRedRun(scratch.owners, defect.property);
        assert.ok(
          hit != null,
          `${defect.key} survived: no scenario turned ${defect.property} red`,
        );
        const v = hit.violations.find((x) => x.property === defect.property)!;
        // The red run is the assertion output a reviewer reads.
        let output = "";
        try {
          assertNoViolations(hit);
        } catch (err) {
          output = err instanceof Error ? err.message : String(err);
        }
        assert.match(output, new RegExp(`${defect.property} `));
        killed.push({
          key: defect.key,
          property: defect.property,
          output: `${hit.scenario} crash@${hit.crashAt}+${hit.restartBlocks}blocks: ${v.property} ${v.message}`,
        });
      } finally {
        scratch?.dispose();
      }
    });
  }

  it("12/12 planted defects killed; defect → failing property", () => {
    assert.equal(PLANTED_DEFECTS.length, 12);
    assert.equal(killed.length, 12, "every planted defect turned the suite red");
    const lines = killed.map(
      (k) => `  ${k.key.padEnd(22)} → ${k.property}  ${k.output}`,
    );
    console.log(`planted defects killed: ${killed.length}/12\n${lines.join("\n")}`);
  });
});
