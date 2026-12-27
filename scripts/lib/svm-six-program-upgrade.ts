/**
 * ADR 0026 §f — six-program upgrade planner.
 *
 * Order: pass → staking → passport → gateway → fixed-price → ascending.
 * After each program: id unchanged, binary digest matches the shipping ELF,
 * capacity still holds. Failure rolls back that program and every program
 * already upgraded in this operation, reverse order. After the sixth program,
 * SetGuardian on both sale programs. Restart reads already-upgraded programs
 * from chain digests. Previous binaries are saved once before the first change
 * and a later run never replaces them. Guardian argument is a public key.
 */

import { encodeSvmInstruction } from "../../lib/svm/encode-instruction.ts";

export const SIX_PROGRAM_ORDER = [
  "kar_pro_pass",
  "kar_pro_staking",
  "kar_passport",
  "kar_gateway",
  "kar_fixed_price",
  "kar_ascending",
] as const;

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

export type SixProgramKey = (typeof SIX_PROGRAM_ORDER)[number];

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
  upgrade(key: SixProgramKey): Promise<void>;
  rollback(key: SixProgramKey, previousElf: Uint8Array): Promise<void>;
  setGuardian(saleKey: "kar_fixed_price" | "kar_ascending", guardian: string): Promise<void>;
  guardianOf(saleKey: "kar_fixed_price" | "kar_ascending"): Promise<string>;
};

export type PreviousBinaryStore = {
  load(): Promise<Map<SixProgramKey, UpgradeProgramSnapshot> | null>;
  saveOnce(previous: ReadonlyMap<SixProgramKey, UpgradeProgramSnapshot>): Promise<void>;
};

export type UpgradeStepLog = {
  key: string;
  action: "skip_already" | "upgrade" | "check" | "rollback" | "set_guardian";
};

export async function loadOrSavePreviousBinaries(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
}): Promise<Map<SixProgramKey, UpgradeProgramSnapshot>> {
  const saved = await args.store.load();
  if (saved != null) {
    for (const key of SIX_PROGRAM_ORDER) {
      if (!saved.has(key)) {
        throw new Error(`svm-six-program-upgrade: saved previous binary missing for ${key}`);
      }
    }
    return saved;
  }
  const previous = new Map<SixProgramKey, UpgradeProgramSnapshot>();
  for (const key of SIX_PROGRAM_ORDER) {
    const snap = await args.chain.snapshot(key);
    const shipping = await args.chain.shippingDigest(key);
    if (snap.digest === shipping) {
      throw new Error(
        "svm-six-program-upgrade: previous binaries were not saved before the first change",
      );
    }
    previous.set(key, snap);
  }
  await args.store.saveOnce(previous);
  const again = await args.store.load();
  if (again == null) {
    throw new Error("svm-six-program-upgrade: previous binaries were not saved");
  }
  return again;
}

export async function runSixProgramUpgrade(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  guardian: string;
  stopAfter?: SixProgramKey | "set_guardian";
  afterCheck?: (key: SixProgramKey) => Promise<void>;
  afterRollback?: (key: SixProgramKey) => Promise<void>;
}): Promise<{ log: UpgradeStepLog[]; completed: boolean }> {
  if (!isPublicKey(args.guardian)) {
    throw new Error("svm-six-program-upgrade: guardian must be a public key");
  }
  assertSixProgramOrder(SIX_PROGRAM_ORDER);
  const log: UpgradeStepLog[] = [];
  const previous = await loadOrSavePreviousBinaries({
    chain: args.chain,
    store: args.store,
  });
  const upgraded: SixProgramKey[] = [];

  for (const key of SIX_PROGRAM_ORDER) {
    const before = await args.chain.snapshot(key);
    const shipping = await args.chain.shippingDigest(key);
    const bytes = await args.chain.shippingBytes(key);
    if (bytes > before.capacityBytes) {
      throw new Error(
        `svm-six-program-upgrade: ${key} artifact ${bytes} exceeds capacity ${before.capacityBytes}`,
      );
    }
    if (before.digest === shipping) {
      log.push({ key, action: "skip_already" });
      upgraded.push(key);
      if (args.afterCheck != null) {
        await args.afterCheck(key);
      }
      continue;
    }
    try {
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
      upgraded.push(key);
    } catch (err) {
      try {
        const rolled = await rollbackSixProgramUpgrade({
          chain: args.chain,
          store: args.store,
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

  for (const sale of ["kar_fixed_price", "kar_ascending"] as const) {
    const current = await args.chain.guardianOf(sale);
    if (current !== args.guardian) {
      await args.chain.setGuardian(sale, args.guardian);
    }
    log.push({ key: sale, action: "set_guardian" });
  }
  if (args.stopAfter === "set_guardian") {
    return { log, completed: false };
  }
  return { log, completed: true };
}

export async function rollbackSixProgramUpgrade(args: {
  chain: UpgradeChain;
  store: PreviousBinaryStore;
  afterRollback?: (key: SixProgramKey) => Promise<void>;
}): Promise<UpgradeStepLog[]> {
  const previous = await args.store.load();
  if (previous == null) {
    throw new Error("svm-six-program-upgrade: no saved previous binaries to roll back");
  }
  const log: UpgradeStepLog[] = [];
  for (const key of [...SIX_PROGRAM_ORDER].reverse()) {
    const prior = previous.get(key);
    if (prior == null) {
      throw new Error(`svm-six-program-upgrade: saved previous binary missing for ${key}`);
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

function isPublicKey(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

export function encodeSetGuardianData(
  program: "kar-fixed-price" | "kar-ascending",
  guardianBytes: Uint8Array,
): Uint8Array {
  if (guardianBytes.length !== 32) {
    throw new Error("svm-six-program-upgrade: guardian bytes must be 32");
  }
  const encoded = encodeSvmInstruction({
    program,
    variant: "SetGuardian",
    fields: { new_guardian: guardianBytes },
  });
  if (!encoded.ok) {
    throw new Error(`svm-six-program-upgrade: ${encoded.detail}`);
  }
  return encoded.data;
}
