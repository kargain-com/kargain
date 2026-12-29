import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { synthesizeElf64WithEFlags } from "../scripts/lib/svm-deploy-artifact.ts";
import { programBinaryDigest } from "../scripts/lib/svm-program-binary-identity.ts";
import { createDirectoryPreviousStore } from "../scripts/lib/svm-six-program-upgrade-store.ts";
import {
  assertSixProgramOrder,
  assertUpgradeProgramOrder,
  inspectUpgradeOperation,
  resolveUpgradeProgramList,
  rollbackSixProgramUpgrade,
  runSixProgramUpgrade,
  SIX_PROGRAM_ORDER,
  type PreviousBinaryStore,
  type SixProgramKey,
  type UpgradeChain,
  type UpgradeProgramSnapshot,
} from "../scripts/lib/svm-six-program-upgrade.ts";

const OLD_ELF = synthesizeElf64WithEFlags(0x1);
const NEW_ELF = synthesizeElf64WithEFlags(0x3);
const NEXT_ELF = synthesizeElf64WithEFlags(0x2);
const OLD_DIGEST = programBinaryDigest(OLD_ELF).digest;
const NEW_DIGEST = programBinaryDigest(NEW_ELF).digest;
const NEXT_DIGEST = programBinaryDigest(NEXT_ELF).digest;

const ROOT = join(fileURLToPath(import.meta.url), "../..");
const SIM = join(ROOT, "test/svm-six-program-upgrade-sim.ts");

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
  shippingDigest?: string;
  shippingElf?: Uint8Array;
}): UpgradeChain & {
  programs: Map<SixProgramKey, UpgradeProgramSnapshot>;
  records: Map<SixProgramKey, string | null>;
  upgrades: string[];
  shippingDigestValue: string;
  shippingElf: Uint8Array;
} {
  const programs = new Map<SixProgramKey, UpgradeProgramSnapshot>();
  const records = new Map<SixProgramKey, string | null>();
  for (const key of SIX_PROGRAM_ORDER) {
    programs.set(key, {
      programId: `id-${key}`,
      digest: OLD_DIGEST,
      capacityBytes: 1000,
      previousElf: Uint8Array.from(OLD_ELF),
    });
    records.set(key, OLD_DIGEST);
  }
  const upgrades: string[] = [];
  const chain = {
    programs,
    records,
    upgrades,
    shippingDigestValue: opts?.shippingDigest ?? NEW_DIGEST,
    shippingElf: opts?.shippingElf ?? NEW_ELF,
    async snapshot(key: SixProgramKey) {
      const row = programs.get(key)!;
      return { ...row, previousElf: Uint8Array.from(row.previousElf) };
    },
    async shippingDigest() {
      return chain.shippingDigestValue;
    },
    async shippingBytes() {
      return chain.shippingElf.byteLength;
    },
    async recordDigest(key: SixProgramKey) {
      return records.get(key) ?? null;
    },
    async upgrade(key: SixProgramKey) {
      upgrades.push(key);
      if (opts?.failOn === key) {
        throw new Error(`planted fail ${key}`);
      }
      const row = programs.get(key)!;
      if (opts?.skipCheck === key) {
        return;
      }
      row.digest = chain.shippingDigestValue;
      row.previousElf = Uint8Array.from(chain.shippingElf);
    },
    async rollback(key: SixProgramKey, previousElf: Uint8Array) {
      const row = programs.get(key)!;
      row.digest = programBinaryDigest(previousElf).digest;
      row.previousElf = Uint8Array.from(previousElf);
    },
  };
  return chain;
}

function seedSim(dir: string): void {
  const programs: Record<string, unknown> = {};
  for (const key of SIX_PROGRAM_ORDER) {
    programs[key] = {
      programId: `id-${key}`,
      digest: OLD_DIGEST,
      capacityBytes: 1000,
      previousElf: [...OLD_ELF],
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
  it("upgrades in §f order and checks after each", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    const result = await runSixProgramUpgrade({ chain, store });
    assert.equal(result.completed, true);
    assert.deepEqual(chain.upgrades, [...SIX_PROGRAM_ORDER]);
    assert.deepEqual(
      result.log.filter((s) => s.action === "check").map((s) => s.key),
      [...SIX_PROGRAM_ORDER],
    );
  });

  it("a subset still follows §f order", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    const programs = resolveUpgradeProgramList("kar_passport,kar_pro_pass");
    assert.deepEqual(programs, ["kar_pro_pass", "kar_passport"]);
    const result = await runSixProgramUpgrade({ chain, store, programs });
    assert.equal(result.completed, true);
    assert.deepEqual(chain.upgrades, ["kar_pro_pass", "kar_passport"]);
    assert.equal(chain.programs.get("kar_pro_staking")!.digest, OLD_DIGEST);
  });

  it("stop after each change, rerun learns already-upgraded programs from chain", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    for (const key of SIX_PROGRAM_ORDER) {
      const stopped = await runSixProgramUpgrade({
        chain,
        store,
        stopAfter: key,
      });
      assert.equal(stopped.completed, false);
      assert.equal(chain.programs.get(key)!.digest, NEW_DIGEST);
    }
    chain.upgrades.length = 0;
    const resumed = await runSixProgramUpgrade({ chain, store });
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
      () => runSixProgramUpgrade({ chain, store }),
      /planted fail kar_passport/,
    );
    assert.equal(chain.programs.get("kar_pro_pass")!.digest, OLD_DIGEST);
    assert.equal(chain.programs.get("kar_pro_staking")!.digest, OLD_DIGEST);
    assert.equal(chain.programs.get("kar_passport")!.digest, OLD_DIGEST);
    assert.equal(chain.programs.get("kar_gateway")!.digest, OLD_DIGEST);
  });

  it("explicit rollback restores previous ELFs in reverse order", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await runSixProgramUpgrade({ chain, store });
    const log = await rollbackSixProgramUpgrade({ chain, store });
    assert.deepEqual(
      log.map((s) => s.key),
      [...SIX_PROGRAM_ORDER].reverse(),
    );
    for (const key of SIX_PROGRAM_ORDER) {
      assert.equal(chain.programs.get(key)!.digest, OLD_DIGEST);
    }
  });

  it("a failed rollback still reports the error that started it", async () => {
    const chain = simulatedChain({ failOn: "kar_pro_staking" });
    chain.rollback = async () => {
      throw new Error("planted rollback fail");
    };
    await assert.rejects(
      () => runSixProgramUpgrade({ chain, store: memoryStore() }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /planted fail kar_pro_staking/);
        assert.match(err.message, /planted rollback fail/);
        return true;
      },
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
        stopAfter: key,
        afterCheck: async (checked) => {
          evidence.set(checked, chain.programs.get(checked)!.digest);
        },
      });
      for (const done of SIX_PROGRAM_ORDER) {
        const digest = chain.programs.get(done)!.digest;
        if (evidence.has(done)) {
          assert.equal(evidence.get(done), digest);
          assert.equal(digest, NEW_DIGEST);
        } else {
          assert.equal(digest, OLD_DIGEST);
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
    assert.throws(
      () => assertUpgradeProgramOrder(["kar_passport", "kar_pro_pass"]),
      /wrong order/,
    );
    assertUpgradeProgramOrder(["kar_pro_pass", "kar_passport"]);
  });

  it("plant: skipped check is red then a real check is green", async () => {
    const dirty = simulatedChain({ skipCheck: "kar_pro_pass" });
    await assert.rejects(
      () => runSixProgramUpgrade({ chain: dirty, store: memoryStore() }),
      /digest .* != shipping/,
    );
    const clean = simulatedChain();
    const result = await runSixProgramUpgrade({
      chain: clean,
      store: memoryStore(),
    });
    assert.equal(result.completed, true);
  });

  it("plant: a second run does not replace saved binaries", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await runSixProgramUpgrade({
      chain,
      store,
      stopAfter: "kar_pro_pass",
    });
    const first = store.saved!.get("kar_pro_pass")!.digest;
    assert.equal(first, OLD_DIGEST);
    await assert.rejects(
      () =>
        store.saveOnce(
          new Map([
            [
              "kar_pro_pass",
              {
                programId: "id-kar_pro_pass",
                digest: NEW_DIGEST,
                capacityBytes: 1000,
                previousElf: Uint8Array.from(NEW_ELF),
              },
            ],
          ]),
        ),
      /already saved/,
    );
    await runSixProgramUpgrade({ chain, store });
    assert.equal(store.saved!.get("kar_pro_pass")!.digest, OLD_DIGEST);
    assert.equal(store.writes, 1);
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
    ];

    const stopped = runSim([...common, "--stop-after", "kar_pro_pass"]);
    assert.equal(stopped.status, 0, stopped.stderr);
    let chain = readJson(join(chainDir, "chain.json"));
    assert.equal(chain.programs.kar_pro_pass!.digest, NEW_DIGEST);
    assert.equal(chain.programs.kar_pro_staking!.digest, OLD_DIGEST);
    const saved = readJson(join(savedDir, "index.json"));
    assert.equal(saved.programs.kar_pro_pass!.digest, OLD_DIGEST);

    const crashed = runSim([...common, "--crash-before-evidence", "--stop-after", "kar_pro_staking"]);
    assert.notEqual(crashed.status, 0);
    chain = readJson(join(chainDir, "chain.json"));
    assert.equal(chain.programs.kar_pro_staking!.digest, NEW_DIGEST);

    const resumed = runSim([...common, "--stop-after", "kar_passport"]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const evidenceAfter = readJson(evidence);
    chain = readJson(join(chainDir, "chain.json"));
    for (const key of ["kar_pro_pass", "kar_pro_staking", "kar_passport"] as const) {
      assert.equal(chain.programs[key]!.digest, NEW_DIGEST);
      assert.equal(evidenceAfter.programs[key]!.digest, chain.programs[key]!.digest);
    }

    const failed = runSim([...common, "--fail-on", "kar_gateway"]);
    assert.notEqual(failed.status, 0);
    chain = readJson(join(chainDir, "chain.json"));
    const evidenceFailed = readJson(evidence);
    for (const key of SIX_PROGRAM_ORDER) {
      assert.equal(chain.programs[key]!.digest, OLD_DIGEST, `${key} rolled back`);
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
      assert.equal(chain.programs[key]!.digest, OLD_DIGEST);
      assert.equal(evidenceRolled.programs[key]!.digest, OLD_DIGEST);
    }
    const savedAfter = readJson(join(savedDir, "index.json"));
    assert.equal(savedAfter.programs.kar_passport!.digest, OLD_DIGEST);
  });

  it("directory store refuses a second save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kargain-svm-upgrade-store-"));
    const store = createDirectoryPreviousStore(dir);
    const previous = new Map<SixProgramKey, UpgradeProgramSnapshot>();
    for (const key of SIX_PROGRAM_ORDER) {
      previous.set(key, {
        programId: `id-${key}`,
        digest: OLD_DIGEST,
        capacityBytes: 1000,
        previousElf: Uint8Array.from(OLD_ELF),
      });
    }
    await store.saveOnce(previous);
    await assert.rejects(() => store.saveOnce(previous), /already saved/);
    const loaded = await store.load();
    assert.equal(loaded!.get("kar_passport")!.digest, OLD_DIGEST);
  });

  it("a later shipping binary in the same previous-dir is refused", async () => {
    const chain = simulatedChain();
    const store = memoryStore();
    await runSixProgramUpgrade({ chain, store });
    chain.shippingDigestValue = NEXT_DIGEST;
    chain.shippingElf = NEXT_ELF;
    await assert.rejects(
      () => runSixProgramUpgrade({ chain, store }),
      /neither the saved previous nor the new binary/,
    );
    assert.equal(chain.programs.get("kar_pro_pass")!.digest, NEW_DIGEST);
    assert.equal(store.saved!.get("kar_pro_pass")!.digest, OLD_DIGEST);
  });

  it("unchanged programs whose record matches are skipped and kept out of the saved set", async () => {
    const chain = simulatedChain();
    for (const key of SIX_PROGRAM_ORDER) {
      if (key === "kar_passport") continue;
      chain.programs.get(key)!.digest = NEW_DIGEST;
      chain.programs.get(key)!.previousElf = Uint8Array.from(NEW_ELF);
      chain.records.set(key, NEW_DIGEST);
    }
    const store = memoryStore();
    const inspected = await inspectUpgradeOperation({
      chain,
      store,
      programs: SIX_PROGRAM_ORDER,
    });
    assert.deepEqual(
      inspected.plans.filter((p) => p.skip).map((p) => p.key),
      SIX_PROGRAM_ORDER.filter((k) => k !== "kar_passport"),
    );
    assert.deepEqual([...inspected.toSave.keys()], ["kar_passport"]);
    const result = await runSixProgramUpgrade({ chain, store });
    assert.equal(result.completed, true);
    assert.deepEqual(chain.upgrades, ["kar_passport"]);
    assert.deepEqual([...store.saved!.keys()], ["kar_passport"]);
  });

  it("chain already new and record stale with no saved previous is refused", async () => {
    const chain = simulatedChain();
    chain.programs.get("kar_passport")!.digest = NEW_DIGEST;
    chain.programs.get("kar_passport")!.previousElf = Uint8Array.from(NEW_ELF);
    chain.records.set("kar_passport", OLD_DIGEST);
    await assert.rejects(
      () =>
        inspectUpgradeOperation({
          chain,
          store: memoryStore(),
          programs: SIX_PROGRAM_ORDER,
        }),
      /kar_passport previous binary is lost/,
    );
  });
});
