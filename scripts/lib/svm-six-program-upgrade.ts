/**
 * ADR 0026 §f — commercial program upgrade planner.
 *
 * Order: pass → staking → passport → gateway → fixed-price → ascending.
 * A run may name any subset; selected programs still follow that order.
 * After each program: id unchanged, binary digest matches the shipping ELF,
 * capacity still holds. Failure rolls back that program and every program
 * already upgraded in this operation, reverse order. Restart reads
 * already-upgraded programs from chain digests. Previous binaries are saved
 * once before the first change and a later run never replaces them.
 * `--previous-dir` belongs to one operation: a selected chain binary must be
 * the saved previous or the new shipping binary.
 * SetGuardian is not part of this operation.
 */

export const SIX_PROGRAM_ORDER = [
  "kar_pro_pass",
  "kar_pro_staking",
  "kar_passport",
  "kar_gateway",
  "kar_fixed_price",
  "kar_ascending",
] as const;

export type SixProgramKey = (typeof SIX_PROGRAM_ORDER)[number];

export function isSixProgramKey(value: string): value is SixProgramKey {
  return (SIX_PROGRAM_ORDER as readonly string[]).includes(value);
}

export function resolveUpgradeProgramList(
  csv: string | undefined,
): SixProgramKey[] {
  if (csv == null || csv.trim() === "") {
    return [...SIX_PROGRAM_ORDER];
  }
  const wanted = new Set(
    csv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (wanted.size === 0) {
    throw new Error("svm-six-program-upgrade: --programs empty");
  }
  for (const key of wanted) {
    if (!isSixProgramKey(key)) {
      throw new Error(
        `svm-six-program-upgrade: ${key} is not a commercial evidence key`,
      );
    }
  }
  return SIX_PROGRAM_ORDER.filter((key) => wanted.has(key));
}

export function assertSixProgramOrder(order: readonly string[]): void {
  if (order.length !== SIX_PROGRAM_ORDER.length) {
    throw new Error("svm-six-program-upgrade: wrong order");
  }
  for (let i = 0; i < SIX_PROGRAM_ORDER.length; i++) {
    if (order[i] !== SIX_PROGRAM_ORDER[i]) {
      throw new Error("svm-six-program-upgrade: wrong order");
    }
  }
}

export function assertUpgradeProgramOrder(order: readonly string[]): void {
  const expected = SIX_PROGRAM_ORDER.filter((key) => order.includes(key));
  if (order.length !== expected.length) {
    throw new Error("svm-six-program-upgrade: wrong order");
  }
  for (let i = 0; i < order.length; i++) {
    if (order[i] !== expected[i]) {
      throw new Error("svm-six-program-upgrade: wrong order");
    }
  }
}

export type UpgradeProgramSnapshot = {
  programId: string;
  digest: string;
  capacityBytes: number;
  previousElf: Uint8Array;
};

export type UpgradeChain = {
  snapshot(key: SixProgramKey): Promise<UpgradeProgramSnapshot>;
  shippingDigest(key: SixProgramKey): Promise<string>;
  shippingBytes(key: SixProgramKey): Promise<number>;
  recordDigest(key: SixProgramKey): Promise<string | null>;
  upgrade(key: SixProgramKey): Promise<void>;
  rollback(key: SixProgramKey, previousElf: Uint8Array): Promise<void>;
};

export type PreviousBinaryStore = {
  load(): Promise<Map<SixProgramKey, UpgradeProgramSnapshot> | null>;
  saveOnce(previous: ReadonlyMap<SixProgramKey, UpgradeProgramSnapshot>): Promise<void>;
};

export type UpgradeStepLog = {
  key: string;
  action: "skip_already" | "upgrade" | "check" | "rollback";
};

export type UpgradeProgramPlan = {
  key: SixProgramKey;
  skip: boolean;
  snapshot: UpgradeProgramSnapshot;
  shipping: string;
};

export async function inspectUpgradeOperation(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  programs: readonly SixProgramKey[];
}): Promise<{
  plans: UpgradeProgramPlan[];
  saved: Map<SixProgramKey, UpgradeProgramSnapshot> | null;
  toSave: Map<SixProgramKey, UpgradeProgramSnapshot>;
}> {
  const saved = await args.store.load();
  const plans: UpgradeProgramPlan[] = [];
  const toSave = new Map<SixProgramKey, UpgradeProgramSnapshot>();

  for (const key of args.programs) {
    const snapshot = await args.chain.snapshot(key);
    const shipping = await args.chain.shippingDigest(key);
    const record = await args.chain.recordDigest(key);
    const prior = saved?.get(key);

    if (saved != null) {
      const isSaved = prior != null && snapshot.digest === prior.digest;
      const isNew = snapshot.digest === shipping;
      if (!isSaved && !isNew) {
        throw new Error(
          `svm-six-program-upgrade: ${key} chain binary is neither the saved previous nor the new binary`,
        );
      }
    }

    if (snapshot.digest === shipping) {
      if (record === shipping) {
        plans.push({ key, skip: true, snapshot, shipping });
        continue;
      }
      if (prior != null) {
        plans.push({ key, skip: true, snapshot, shipping });
        continue;
      }
      throw new Error(
        `svm-six-program-upgrade: ${key} previous binary is lost`,
      );
    }

    if (saved != null && prior == null) {
      throw new Error(`svm-six-program-upgrade: saved previous binary missing for ${key}`);
    }
    plans.push({ key, skip: false, snapshot, shipping });
    if (saved == null) {
      toSave.set(key, snapshot);
    }
  }

  return { plans, saved, toSave };
}

export async function loadOrSavePreviousBinaries(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  programs: readonly SixProgramKey[];
}): Promise<Map<SixProgramKey, UpgradeProgramSnapshot>> {
  const inspected = await inspectUpgradeOperation(args);
  if (inspected.saved != null) {
    return inspected.saved;
  }
  if (inspected.toSave.size === 0) {
    return new Map();
  }
  await args.store.saveOnce(inspected.toSave);
  const again = await args.store.load();
  if (again == null) {
    throw new Error("svm-six-program-upgrade: previous binaries were not saved");
  }
  return again;
}

export async function runSixProgramUpgrade(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  programs?: readonly SixProgramKey[];
  stopAfter?: SixProgramKey;
  afterCheck?: (key: SixProgramKey) => Promise<void>;
  afterRollback?: (key: SixProgramKey) => Promise<void>;
}): Promise<{ log: UpgradeStepLog[]; completed: boolean }> {
  const programs = args.programs ?? SIX_PROGRAM_ORDER;
  assertUpgradeProgramOrder(programs);
  const log: UpgradeStepLog[] = [];
  const inspected = await inspectUpgradeOperation({
    chain: args.chain,
    store: args.store,
    programs,
  });
  if (inspected.saved == null && inspected.toSave.size > 0) {
    await args.store.saveOnce(inspected.toSave);
  }

  for (const plan of inspected.plans) {
    const key = plan.key;
    const before = await args.chain.snapshot(key);
    try {
      const shipping = await args.chain.shippingDigest(key);
      const bytes = await args.chain.shippingBytes(key);
      if (bytes > before.capacityBytes) {
        throw new Error(
          `svm-six-program-upgrade: ${key} artifact ${bytes} exceeds capacity ${before.capacityBytes}`,
        );
      }
      if (before.digest === shipping) {
        log.push({ key, action: "skip_already" });
        if (args.afterCheck != null) {
          await args.afterCheck(key);
        }
        continue;
      }
      await args.chain.upgrade(key);
      log.push({ key, action: "upgrade" });
      const after = await args.chain.snapshot(key);
      if (after.programId !== before.programId) {
        throw new Error(`svm-six-program-upgrade: ${key} program id changed`);
      }
      if (after.digest !== shipping) {
        throw new Error(
          `svm-six-program-upgrade: ${key} digest ${after.digest} != shipping ${shipping}`,
        );
      }
      if (after.capacityBytes < bytes) {
        throw new Error(
          `svm-six-program-upgrade: ${key} capacity ${after.capacityBytes} no longer holds ${bytes}`,
        );
      }
      log.push({ key, action: "check" });
    } catch (err) {
      try {
        const rolled = await rollbackSixProgramUpgrade({
          chain: args.chain,
          store: args.store,
          programs,
          afterRollback: args.afterRollback,
        });
        log.push(...rolled);
      } catch (rollbackErr) {
        const started = err instanceof Error ? err.message : String(err);
        const rollback = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        throw new Error(`${started}; rollback failed: ${rollback}`);
      }
      throw err;
    }
    if (args.afterCheck != null) {
      await args.afterCheck(key);
    }
    if (args.stopAfter === key) {
      return { log, completed: false };
    }
  }

  return { log, completed: true };
}

export async function rollbackSixProgramUpgrade(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  programs?: readonly SixProgramKey[];
  afterRollback?: (key: SixProgramKey) => Promise<void>;
}): Promise<UpgradeStepLog[]> {
  const programs = args.programs ?? SIX_PROGRAM_ORDER;
  assertUpgradeProgramOrder(programs);
  const previous = await args.store.load();
  if (previous == null) {
    throw new Error("svm-six-program-upgrade: no saved previous binaries to roll back");
  }
  const log: UpgradeStepLog[] = [];
  for (const key of [...programs].reverse()) {
    const prior = previous.get(key);
    if (prior == null) {
      continue;
    }
    const now = await args.chain.snapshot(key);
    if (now.digest !== prior.digest) {
      await args.chain.rollback(key, prior.previousElf);
      log.push({ key, action: "rollback" });
    }
    const checked = await args.chain.snapshot(key);
    if (checked.digest !== prior.digest) {
      throw new Error(`svm-six-program-upgrade: ${key} digest after rollback != saved previous`);
    }
    if (args.afterRollback != null) {
      await args.afterRollback(key);
    }
  }
  return log;
}
