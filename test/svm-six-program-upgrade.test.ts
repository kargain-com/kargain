import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createDirectoryPreviousStore } from "../scripts/lib/svm-six-program-upgrade-store.ts";
import {
  assertSixProgramOrder,
  encodeSetGuardianData,
  rollbackSixProgramUpgrade,
  runSixProgramUpgrade,
  SIX_PROGRAM_ORDER,
  type PreviousBinaryStore,
  type SixProgramKey,
  type UpgradeChain,
  type UpgradeProgramSnapshot,
} from "../scripts/lib/svm-six-program-upgrade.ts";

const GUARDIAN = "11111111111111111111111111111112";
const ROOT = join(fileURLToPath(import.meta.url), "../..");
const SIM = join(ROOT, "test/svm-six-program-upgrade-sim.ts");

type SimProgram = UpgradeProgramSnapshot & { guardian: string };

function memoryStore(): PreviousBinaryStore & {
  saved: Map<SixProgramKey, UpgradeProgramSnapshot> | null;
  writes: number;
} {
  const state = {
    saved: null as Map<SixProgramKey, UpgradeProgramSnapshot> | null,
    writes: 0,
    async load() {
      return state.saved;
    },
    async saveOnce(previous: ReadonlyMap<SixProgramKey, UpgradeProgramSnapshot>) {
      if (state.saved != null) {
        throw new Error("svm-six-program-upgrade-store: previous binaries already saved");
      }
      state.writes += 1;
      state.saved = new Map(
        [...previous.entries()].map(([k, v]) => [
          k,
          { ...v, previousElf: Uint8Array.from(v.previousElf) },
        ]),
      );
    },
  };
  return state;
}

function simulatedChain(opts?: {
  failOn?: SixProgramKey;
  skipCheck?: SixProgramKey;
}): UpgradeChain & { programs: Map<SixProgramKey, SimProgram>; upgrades: string[] } {
  const programs = new Map<SixProgramKey, SimProgram>();
  for (const key of SIX_PROGRAM_ORDER) {
    programs.set(key, {
      programId: `id-${key}`,
      digest: `old-${key}`,
      capacityBytes: 1000,
      previousElf: Uint8Array.from([1, 2, 3]),
      guardian: "old-guardian",
    });
  }
  const upgrades: string[] = [];
  return {
    programs,
    upgrades,
    async snapshot(key) {
      const row = programs.get(key)!;
      return { ...row, previousElf: Uint8Array.from(row.previousElf) };
    },
    async shippingDigest(key) {
      return `new-${key}`;
    },
    async shippingBytes() {
      return 800;
    },
    async upgrade(key) {
      upgrades.push(key);
      if (opts?.failOn === key) {
        throw new Error(`planted fail ${key}`);
      }
      const row = programs.get(key)!;
      if (opts?.skipCheck === key) {
        return;
      }
      row.digest = `new-${key}`;
      row.previousElf = Uint8Array.from([9, 9, 9]);
    },
    async rollback(key, previousElf) {
      const row = programs.get(key)!;
      row.digest = `old-${key}`;
      row.previousElf = Uint8Array.from(previousElf);
    },
    async setGuardian(saleKey, guardian) {
      programs.get(saleKey)!.guardian = guardian;
    },
    async guardianOf(saleKey) {
      return programs.get(saleKey)!.guardian;
    },
  };
}

function seedSim(dir: string): void {
  const programs: Record<string, unknown> = {};
  for (const key of SIX_PROGRAM_ORDER) {
    programs[key] = {
      programId: `id-${key}`,
      digest: `old-${key}`,
      capacityBytes: 1000,
      previousElf: [1, 2, 3],
      guardian: "old-guardian",
    };
  }
  writeFileSync(join(dir, "chain.json"), `${JSON.stringify({ programs }, null, 2)}\n`);
}

function runSim(args: string[]): { status: number; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", "tsx", SIM, ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { status: r.status ?? 1, stderr: `${r.stderr ?? ""}${r.stdout ?? ""}` };
}

function readJson(path: string): {
  programs: Record<string, { digest: string; previousElf?: number[] }>;
} {
  return JSON.parse(readFileSync(path, "utf8")) as {
    programs: Record<string, { digest: string; previousElf?: number[] }>;
  };
}

describe("svm-six-program-upgrade", () => {
  it("upgrades in §f order, checks after each, then SetGuardian", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    const result = await runSixProgramUpgrade({ chain, store, guardian: GUARDIAN });
    assert.equal(result.completed, true);
    assert.deepEqual(chain.upgrades, [...SIX_PROGRAM_ORDER]);
    assert.equal(chain.programs.get("kar_fixed_price")!.guardian, GUARDIAN);
    assert.equal(chain.programs.get("kar_ascending")!.guardian, GUARDIAN);
    assert.deepEqual(
      result.log.filter((s) => s.action === "check").map((s) => s.key),
      [...SIX_PROGRAM_ORDER],
    );
  });

  it("stop after each change, rerun learns already-upgraded programs from chain", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    for (const key of SIX_PROGRAM_ORDER) {
      const stopped = await runSixProgramUpgrade({
        chain,
        store,
        guardian: GUARDIAN,
        stopAfter: key,
      });
      assert.equal(stopped.completed, false);
      assert.equal(chain.programs.get(key)!.digest, `new-${key}`);
    }
    chain.upgrades.length = 0;
    const resumed = await runSixProgramUpgrade({ chain, store, guardian: GUARDIAN });
    assert.equal(resumed.completed, true);
    assert.deepEqual(chain.upgrades, []);
    assert.equal(
      resumed.log.filter((s) => s.action === "skip_already").length,
      SIX_PROGRAM_ORDER.length,
    );
  });

  it("failed step rolls back that program and every earlier upgrade in reverse", async () => {
    const chain = simulatedChain({ failOn: "kar_passport" });
    const store = memoryStore();
    await assert.rejects(
      () => runSixProgramUpgrade({ chain, store, guardian: GUARDIAN }),
      /planted fail kar_passport/,
    );
    assert.equal(chain.programs.get("kar_pro_pass")!.digest, "old-kar_pro_pass");
    assert.equal(chain.programs.get("kar_pro_staking")!.digest, "old-kar_pro_staking");
    assert.equal(chain.programs.get("kar_passport")!.digest, "old-kar_passport");
    assert.equal(chain.programs.get("kar_gateway")!.digest, "old-kar_gateway");
  });

  it("explicit rollback restores previous ELFs in reverse order", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await runSixProgramUpgrade({ chain, store, guardian: GUARDIAN });
    const log = await rollbackSixProgramUpgrade({ chain, store });
    assert.deepEqual(
      log.map((s) => s.key),
      [...SIX_PROGRAM_ORDER].reverse(),
    );
    for (const key of SIX_PROGRAM_ORDER) {
      assert.equal(chain.programs.get(key)!.digest, `old-${key}`);
    }
  });

  it("a failed rollback still reports the error that started it", async () => {
    const chain = simulatedChain({ failOn: "kar_pro_staking" });
    chain.rollback = async () => {
      throw new Error("planted rollback fail");
    };
    await assert.rejects(
      () => runSixProgramUpgrade({ chain, store: memoryStore(), guardian: GUARDIAN }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /planted fail kar_pro_staking/);
        assert.match(err.message, /planted rollback fail/);
        return true;
      },
    );
  });

  it("guardian command takes a public key, never a path", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await assert.rejects(
      () => runSixProgramUpgrade({ chain, store, guardian: "/tmp/guardian.json" }),
      /guardian must be a public key/,
    );
  });

  it("after every stop, programs and evidence agree", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    const evidence = new Map<string, string>();
    for (const key of SIX_PROGRAM_ORDER) {
      await runSixProgramUpgrade({
        chain,
        store,
        guardian: GUARDIAN,
        stopAfter: key,
        afterCheck: async (checked) => {
          evidence.set(checked, chain.programs.get(checked)!.digest);
        },
      });
      for (const done of SIX_PROGRAM_ORDER) {
        const digest = chain.programs.get(done)!.digest;
        if (evidence.has(done)) {
          assert.equal(evidence.get(done), digest);
          assert.equal(digest, `new-${done}`);
        } else {
          assert.equal(digest, `old-${done}`);
        }
      }
    }
  });

  it("plant: wrong order is red then the §f order is green", () => {
    assert.throws(
      () =>
        assertSixProgramOrder([
          "kar_passport",
          "kar_pro_pass",
          "kar_pro_staking",
          "kar_gateway",
          "kar_fixed_price",
          "kar_ascending",
        ]),
      /wrong order/,
    );
    assertSixProgramOrder([...SIX_PROGRAM_ORDER]);
  });

  it("plant: skipped check is red then a real check is green", async () => {
    const dirty = simulatedChain({ skipCheck: "kar_pro_pass" });
    await assert.rejects(
      () => runSixProgramUpgrade({ chain: dirty, store: memoryStore(), guardian: GUARDIAN }),
      /digest .* != shipping/,
    );
    const clean = simulatedChain();
    const result = await runSixProgramUpgrade({
      chain: clean,
      store: memoryStore(),
      guardian: GUARDIAN,
    });
    assert.equal(result.completed, true);
  });

  it("plant: a second run does not replace saved binaries", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await runSixProgramUpgrade({
      chain,
      store,
      guardian: GUARDIAN,
      stopAfter: "kar_pro_pass",
    });
    const first = store.saved!.get("kar_pro_pass")!.digest;
    assert.equal(first, "old-kar_pro_pass");
    await assert.rejects(
      () =>
        store.saveOnce(
          new Map([
            [
              "kar_pro_pass",
              {
                programId: "id-kar_pro_pass",
                digest: "new-kar_pro_pass",
                capacityBytes: 1000,
                previousElf: Uint8Array.from([9, 9, 9]),
              },
            ],
          ]),
        ),
      /already saved/,
    );
    await runSixProgramUpgrade({ chain, store, guardian: GUARDIAN });
    assert.equal(store.saved!.get("kar_pro_pass")!.digest, "old-kar_pro_pass");
    assert.equal(store.writes, 1);
  });

  it("SetGuardian data is ordinal plus 32-byte public key", () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
    const fp = encodeSetGuardianData("kar-fixed-price", bytes);
    const asc = encodeSetGuardianData("kar-ascending", bytes);
    assert.equal(fp[0], 28);
    assert.equal(asc[0], 33);
    assert.equal(fp.length, 33);
    assert.deepEqual([...fp.slice(1)], [...bytes]);
  });

  it("separate processes: stop, crash before evidence, rerun, later failure, rollback", () => {
    const root = mkdtempSync(join(tmpdir(), "kargain-svm-upgrade-sim-"));
    const chainDir = join(root, "chain");
    const savedDir = join(root, "saved");
    const evidence = join(root, "evidence.json");
    spawnSync("mkdir", ["-p", chainDir]);
    seedSim(chainDir);

    const common = [
      "--chain-dir",
      chainDir,
      "--saved-dir",
      savedDir,
      "--evidence",
      evidence,
      "--guardian",
      GUARDIAN,
    ];

    const stopped = runSim([...common, "--stop-after", "kar_pro_pass"]);
    assert.equal(stopped.status, 0, stopped.stderr);
    let chain = readJson(join(chainDir, "chain.json"));
    assert.equal(chain.programs.kar_pro_pass!.digest, "new-kar_pro_pass");
    assert.equal(chain.programs.kar_pro_staking!.digest, "old-kar_pro_staking");
    const saved = readJson(join(savedDir, "index.json"));
    assert.equal(saved.programs.kar_pro_pass!.digest, "old-kar_pro_pass");

    const crashed = runSim([...common, "--crash-before-evidence", "--stop-after", "kar_pro_staking"]);
    assert.notEqual(crashed.status, 0);
    chain = readJson(join(chainDir, "chain.json"));
    assert.equal(chain.programs.kar_pro_staking!.digest, "new-kar_pro_staking");

    const resumed = runSim([...common, "--stop-after", "kar_passport"]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const evidenceAfter = readJson(evidence);
    chain = readJson(join(chainDir, "chain.json"));
    for (const key of ["kar_pro_pass", "kar_pro_staking", "kar_passport"] as const) {
      assert.equal(chain.programs[key]!.digest, `new-${key}`);
      assert.equal(evidenceAfter.programs[key]!.digest, chain.programs[key]!.digest);
    }

    const failed = runSim([...common, "--fail-on", "kar_gateway"]);
    assert.notEqual(failed.status, 0);
    chain = readJson(join(chainDir, "chain.json"));
    const evidenceFailed = readJson(evidence);
    for (const key of SIX_PROGRAM_ORDER) {
      assert.equal(chain.programs[key]!.digest, `old-${key}`, `${key} rolled back`);
      assert.equal(
        evidenceFailed.programs[key]!.digest,
        chain.programs[key]!.digest,
        `${key} evidence after automatic rollback`,
      );
    }

    const again = runSim(common);
    assert.equal(again.status, 0, again.stderr);
    const rolled = runSim([...common, "--rollback"]);
    assert.equal(rolled.status, 0, rolled.stderr);
    chain = readJson(join(chainDir, "chain.json"));
    const evidenceRolled = readJson(evidence);
    for (const key of SIX_PROGRAM_ORDER) {
      assert.equal(chain.programs[key]!.digest, `old-${key}`);
      assert.equal(evidenceRolled.programs[key]!.digest, `old-${key}`);
    }
    const savedAfter = readJson(join(savedDir, "index.json"));
    assert.equal(savedAfter.programs.kar_passport!.digest, "old-kar_passport");
  });

  it("directory store refuses a second save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kargain-svm-upgrade-store-"));
    const store = createDirectoryPreviousStore(dir);
    const previous = new Map<SixProgramKey, UpgradeProgramSnapshot>();
    for (const key of SIX_PROGRAM_ORDER) {
      previous.set(key, {
        programId: `id-${key}`,
        digest: `old-${key}`,
        capacityBytes: 1000,
        previousElf: Uint8Array.from([1, 2, 3]),
      });
    }
    await store.saveOnce(previous);
    await assert.rejects(() => store.saveOnce(previous), /already saved/);
    const loaded = await store.load();
    assert.equal(loaded!.get("kar_passport")!.digest, "old-kar_passport");
  });
});
