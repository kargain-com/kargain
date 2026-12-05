/**
 * Storage automaton, port level (ADR 0017): the REAL `ensureStorageCredit`,
 * `runStorageUploadJob` and EVM port factory, driven through their ports
 * against the simulated chain (EVM + SVM) and the simulated Turbo world.
 *
 * - Scenarios: the ADR model's matrix (76) under the model's own names, plus
 *   the port's own seams. A name map fails when a model scenario has no port
 *   counterpart, or the port invents a name the model does not list.
 * - Design: every scenario, crash injected after every store mutation and
 *   every external send; the next life restarts from the persisted store and
 *   the simulated world. All properties hold.
 * - Residual: a wallet that broadcasts a signed deposit after the abandon
 *   window. Reported red (P1), never design-green.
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
  MODEL_SCENARIO_NAMES,
  PORT_ONLY_SCENARIOS,
  RESIDUAL_SCENARIO_NAMES,
  RESIDUAL_SCENARIOS,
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
  it("name map: every model scenario has a port counterpart or is the residual", () => {
    assert.equal(MODEL_SCENARIO_NAMES.length, 76);
    const port = new Set(SCENARIOS.map((s) => s.name));
    const residual = new Set(RESIDUAL_SCENARIOS.map((s) => s.name));
    assert.equal(port.size, SCENARIOS.length, "port scenario names are unique");
    for (const name of MODEL_SCENARIO_NAMES) {
      assert.ok(port.has(name) || residual.has(name), `no port scenario named ${name}`);
      assert.ok(!(port.has(name) && residual.has(name)), `${name} is both design and residual`);
    }
    for (const name of RESIDUAL_SCENARIO_NAMES) {
      assert.ok(residual.has(name), `no port residual named ${name}`);
      assert.ok(!port.has(name), `${name} must not be a design scenario`);
    }
    const modelNames = new Set<string>(MODEL_SCENARIO_NAMES);
    const portOnly = new Set(PORT_ONLY_SCENARIOS.map((s) => s.name));
    for (const name of port) {
      assert.ok(modelNames.has(name) || portOnly.has(name), `${name} is neither a model name nor port-only`);
    }
    assert.equal(port.size, MODEL_SCENARIO_NAMES.length + PORT_ONLY_SCENARIOS.length);
    assert.equal([...residual].length, RESIDUAL_SCENARIO_NAMES.length);
  });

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

describe("storage automaton port: residual risk is reported, not design-green", () => {
  for (const sc of RESIDUAL_SCENARIOS) {
    it(`residual: ${sc.name} turns P1 red`, async () => {
      const swept = await sweepScenario(PRODUCT, sc);
      const properties = new Set(
        swept.red.flatMap((r) => r.violations.map((v) => v.property)),
      );
      // A residual that went green is no longer residual: move it to the design matrix.
      assert.ok(swept.red.length > 0, `${sc.name} no longer fails; promote it to the design matrix`);
      assert.ok(properties.has("P1"), `${sc.name} red on ${[...properties].join(",")}, expected P1`);
      const first = swept.red.find((r) => r.violations.some((v) => v.property === "P1"))!;
      const line = first.violations.find((v) => v.property === "P1")!;
      console.log(
        `residual ${sc.name}: ${swept.red.length}/${swept.runs} runs red (${[...properties].join(",")}); e.g. crash@${first.crashAt}+${first.restartBlocks}blocks: ${line.property} ${line.message}`,
      );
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
