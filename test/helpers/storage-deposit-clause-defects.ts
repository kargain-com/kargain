/**
 * Planted defects for the storage-deposit / evm-tx-confirm chokepoint clauses.
 *
 * Each defect is an anchored source patch that breaks exactly one clause of a
 * REAL owner module. The owners are copied into a scratch tree under
 * `os.tmpdir()` — never into the repository — mirroring the repository layout,
 * together with a copy of `test/storage-deposit-policy.test.ts`; `@/` imports
 * are rewritten to the repository (or to the scratch owner), the patch is
 * applied to the copy, and the copied policy test is run against the copied
 * owners. `expectedFailTest` must go red. Product code carries no defect
 * switch.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const POLICY_TEST = "test/storage-deposit-policy.test.ts";

/** Owner modules a clause defect may patch (repo-relative). */
export const OWNER_FILES = [
  "lib/storage/storage-deposit.ts",
  "lib/storage/storage-deposit-ports.ts",
  "lib/web3/evm-tx-confirm.ts",
] as const;

export type OwnerFile = (typeof OWNER_FILES)[number];

const DEPOSIT: OwnerFile = "lib/storage/storage-deposit.ts";
const PORTS: OwnerFile = "lib/storage/storage-deposit-ports.ts";
const CONFIRM: OwnerFile = "lib/web3/evm-tx-confirm.ts";

export type Edit = {
  file: OwnerFile;
  /** Anchor; a string is matched literally. */
  search: string | RegExp;
  replace: string;
  /** Exact number of anchor matches (default 1); anything else = stale patch. */
  count?: number;
};

export type ClauseDefect = {
  clause: string;
  key: string;
  /** What the defect does, in the owner's terms. */
  doc: string;
  files: readonly OwnerFile[];
  patch: readonly Edit[];
  /** Substring of an `it(...)` name in `test/storage-deposit-policy.test.ts`. */
  expectedFailTest: string;
};

/** Replace exactly `count` occurrences; the anchor must exist, or the patch is stale. */
function replaceAnchored(
  src: string,
  from: string | RegExp,
  to: string,
  count: number,
): string {
  const pattern =
    typeof from === "string"
      ? new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")
      : new RegExp(
          from.source,
          from.flags.includes("g") ? from.flags : `${from.flags}g`,
        );
  const found = src.match(pattern)?.length ?? 0;
  if (found !== count) {
    throw new Error(
      `clause-defect anchor matched ${found}x, expected ${count}x: ${String(from).slice(0, 100)}`,
    );
  }
  // A RegExp anchor may use `$1` captures in `to`; a literal anchor is verbatim.
  return typeof from === "string" ? src.replace(pattern, () => to) : src.replace(pattern, to);
}

const defect = (d: ClauseDefect): ClauseDefect => d;

export const CLAUSE_DEFECTS: readonly ClauseDefect[] = [
  // ------------------------------------------------------------ Web Lock
  defect({
    clause: "Web Lock",
    key: "noLock",
    doc: "runs the critical section without the cross-tab lock",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          /return await locks\.request\(primaryKey, \(\) =>\s*criticalSection\(\{ ctx, account, requiredWinc: args\.requiredWinc \}\),\s*\);/,
        replace:
          "return await criticalSection({ ctx, account, requiredWinc: args.requiredWinc });",
      },
    ],
    expectedFailTest: "two tabs: serialised lock → one send",
  }),
  defect({
    clause: "Web Lock",
    key: "lockAbsentTolerated",
    doc: "proceeds without any lock when the browser has no Web Locks",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "const locks = args.ports.locks ?? defaultStorageDepositLock();",
        replace:
          "const locks = args.ports.locks ?? defaultStorageDepositLock() ?? { request: async <T>(_n: string, run: () => Promise<T>) => run() };",
      },
    ],
    expectedFailTest: "no Web Locks → deposit_lock_unavailable",
  }),
  defect({
    clause: "Web Lock",
    key: "lockNameGlobal",
    doc: "names the lock by a constant instead of the balance identity (record key)",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "locks.request(primaryKey, () =>",
        replace: 'locks.request("kargain:storage-deposit", () =>',
      },
    ],
    expectedFailTest: "critical section runs inside the lock named by the balance identity",
  }),

  // ------------------------------------------------------ intent before send
  defect({
    clause: "intent before send",
    key: "noIntentEvm",
    doc: "EVM: asks the wallet without persisting the intent first",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: /persist\(ctx\.store, ctx\.primaryKey, intent\);(\s*let txHash)/,
        replace: "$1",
      },
    ],
    expectedFailTest: "EVM: intent (pending nonce, amount, token) is persisted before the wallet is asked",
  }),
  defect({
    clause: "intent before send",
    key: "noIntentSvm",
    doc: "SVM: signs and sends without persisting the intent (blockhash, lastValid) first",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: /persist\(ctx\.store, ctx\.primaryKey, intent\);(\s*const sent = await sendSvmNativeTransfer)/,
        replace: "$1",
      },
    ],
    expectedFailTest: "SVM: intent carries the blockhash + lastValidBlockHeight the transfer uses",
  }),
  defect({
    clause: "intent before send",
    key: "ambiguousSendClearsIntent",
    doc: "an ambiguous wallet failure clears the intent, so a retry sends a second deposit",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          "// Ambiguous: the wallet may have broadcast. The intent stays and resolves.",
        replace: "clearStorageDepositRecord(ctx.store, ctx.primaryKey);",
      },
    ],
    expectedFailTest: "ambiguous send error keeps the intent; retry adopts the tx",
  }),
  defect({
    clause: "intent before send",
    key: "notBroadcastKeepsIntent",
    doc: "StorageDepositNotBroadcast leaves the intent, blocking every retry",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          /(if \(err instanceof StorageDepositNotBroadcast\) \{\s*)clearStorageDepositRecord\(ctx\.store, ctx\.primaryKey\);/,
        replace: "$1",
      },
    ],
    expectedFailTest: "StorageDepositNotBroadcast clears the intent",
  }),
  defect({
    clause: "intent before send",
    key: "intentMatchAny",
    doc: "intent recovery adopts any payer tx at a later nonce, not only the deposit",
    files: [PORTS],
    patch: [
      {
        file: PORTS,
        search: /paysTarget\(tx, to, value\) &&\s*tx\.value === value &&\s*/,
        replace: "",
      },
    ],
    expectedFailTest: "findDepositTx: exact target + value only",
  }),

  // ------------------------------------------------- finalized-only negatives
  defect({
    clause: "finalized-only negatives",
    key: "evmCancelUnfinalized",
    doc: "EVM ports declare a deposit cancelled on a replacement that is not finalized",
    files: [PORTS],
    patch: [
      {
        file: PORTS,
        search: "if (replacement == null || replacement.block > finalizedBlock) {",
        replace: "if (replacement == null) {",
      },
    ],
    expectedFailTest: "replacement at the nonce: to ≠ target → cancelled only when finalized",
  }),
  defect({
    clause: "finalized-only negatives",
    key: "evmRevertUnfinalized",
    doc: "EVM ports declare a reverted receipt negative before its block is finalized",
    files: [PORTS],
    patch: [
      {
        file: PORTS,
        search:
          /return receipt\.blockNumber <= finalizedBlock\s*\? \{ kind: "reverted" \}\s*: \{ kind: "pending" \};/,
        replace: 'return { kind: "reverted" };',
      },
    ],
    expectedFailTest: "reverted receipt: finalized → reverted; unfinalized → pending",
  }),
  defect({
    clause: "finalized-only negatives",
    key: "evmPendingIsNegative",
    doc: "owner treats the port's pending verdict as a cancellation and clears the record",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          'if (outcome.kind === "pending") {\n        return { kind: "keep", record, awaited: "chain_confirmation" };\n      }',
        replace:
          'if (outcome.kind === "pending") {\n        ctx.notices.push({ cause: "deposit_cancelled", txId: record.txHash });\n        return { kind: "clear" };\n      }',
      },
    ],
    expectedFailTest: "EVM cancelled → cleared + deposit_cancelled notice; pending → entry kept",
  }),
  defect({
    clause: "finalized-only negatives",
    key: "svmExpiredUnfinalized",
    doc: "SVM expired is a negative without re-reading the finalized height past lastValid",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "if (finalized <= BigInt(start.lastValidBlockHeight)) {",
        replace: "if (false as boolean) {",
      },
    ],
    expectedFailTest: "SVM expired is a negative only once the finalized height passed lastValid",
  }),
  defect({
    clause: "finalized-only negatives",
    key: "svmPrematureNotSent",
    doc: "declares an SVM intent not sent before lastValidBlockHeight has passed",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          /search\.kind === "none" &&\s*height > BigInt\(record\.lastValidBlockHeight\)/,
        replace: 'search.kind === "none"',
      },
    ],
    expectedFailTest: "SVM intent is 'not sent' only past lastValid on finalized height",
  }),

  // ---------------------------------------------------- submit-state clearing
  defect({
    clause: "submit-state clearing",
    key: "clearOnSubmitPending",
    doc: "treats the service's pendingTransaction answer as done and clears the record",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }',
        replace:
          'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }\n  if (answer.kind === "pendingTransaction") return { kind: "clear" };',
      },
    ],
    expectedFailTest: "pendingTransaction (service needs more confirmations) keeps the entry",
  }),
  defect({
    clause: "submit-state clearing",
    key: "clearOnNotSeen",
    doc: "clears the record when the service has not seen the transaction yet (notFound)",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }',
        replace:
          'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }\n  if (answer.kind === "notFound") return { kind: "clear" };',
      },
    ],
    expectedFailTest: "notFound keeps the entry",
  }),
  defect({
    clause: "submit-state clearing",
    key: "creditedKeeps",
    doc: "keeps the record after the service credited the transaction",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }',
        replace: "",
      },
    ],
    expectedFailTest: "creditedTransaction clears the entry",
  }),
  defect({
    clause: "submit-state clearing",
    key: "failedKeeps",
    doc: "keeps the record (and raises no credit-holder notice) after failedTransaction",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          /ctx\.notices\.push\(\{\n      cause: "deposit_failed",\n      txId,\n      creditHolderName: creditHolderNameFor\(ctx\.plan\),\n    \}\);\n    return \{ kind: "clear" \};/,
        replace:
          'return { kind: "keep", record, awaited: "service_acknowledgement" };',
      },
    ],
    expectedFailTest: "failedTransaction clears the entry and surfaces a notice with the full tx id for Turbo",
  }),

  // ------------------------------------------------------- balance never clears
  defect({
    clause: "balance never clears",
    key: "clearOnBalance",
    doc: "clears the open deposit record as soon as the service balance covers the job",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          'if (balance.kind === "winc" && balance.winc >= requiredWinc) {\n      // `balance` only when this call saw no deposit entry at all.\n      const metBy: StorageCreditMetBy =\n        hadOpenEntry || ctx.creditedThisCall || sendCount > 0\n          ? "deposit"\n          : "balance";\n      return { kind: "ok", notices: ctx.notices, metBy };\n    }',
        replace:
          'if (balance.kind === "winc" && balance.winc >= requiredWinc) {\n      for (const slot of slots) clearStorageDepositRecord(ctx.store, slot.key);\n      // `balance` only when this call saw no deposit entry at all.\n      const metBy: StorageCreditMetBy =\n        hadOpenEntry || ctx.creditedThisCall || sendCount > 0\n          ? "deposit"\n          : "balance";\n      return { kind: "ok", notices: ctx.notices, metBy };\n    }',
      },
    ],
    expectedFailTest: "balance ≥ required with an unresolved entry → ok metBy deposit, entry still there",
  }),
  defect({
    clause: "balance never clears",
    key: "openEntryNoLongerBlocks",
    doc: "an unresolved entry stops blocking when the balance is short — a second deposit is sent",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search:
          /if \(hasBlocking\) \{\s*\/\/ In flight: never refuse on a transient\/unreadable balance — wait on the service\.\s*if \(balance\.kind !== "winc"\) \{\s*return pendingWhileOpen\(ctx, slots, "service_acknowledgement"\);\s*\}\s*const awaited = ctx\.pendingAwaited;\s*if \(awaited == null\) \{\s*throw new StorageDepositRefusal\("deposit_service_unavailable", \{\s*detail: "pending_awaited_unset",\s*\}\);\s*\}\s*return pendingWhileOpen\(ctx, slots, awaited\);\s*\}/,
        replace: "",
      },
    ],
    expectedFailTest: "control: the kept entry blocks again as soon as the balance is short",
  }),

  // ------------------------------------------------------------ pinned target
  defect({
    clause: "pinned target",
    key: "targetNotCompared",
    doc: "sends to the pinned address without comparing it to what the service reports",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "if (!same) {",
        replace: "if (false as boolean) {",
      },
    ],
    expectedFailTest: "service reports a different address → deposit_target_mismatch",
  }),
  defect({
    clause: "pinned target",
    key: "targetTokenMissingTolerated",
    doc: "accepts a service that omits the token from its info answer",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "if (!same) {",
        replace: "if (!same && reported != null) {",
      },
    ],
    expectedFailTest: "service omits the token → deposit_target_mismatch",
  }),
  defect({
    clause: "pinned target",
    key: "targetCaseSensitive",
    doc: "compares EVM addresses as strings instead of by value",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "isAddressEqual(pinned, reported)",
        replace: "pinned === reported",
      },
    ],
    expectedFailTest: "EVM address compare is by value, not by case",
  }),

  // ------------------------------------------------ net-rate / forward quote
  defect({
    clause: "net-rate / forward quote",
    key: "grossRate",
    doc: "sizes the deposit from the pre-fee rate and skips the forward-quote check",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "let amount = ceilDiv(target * reference, refQuote.winc);",
        replace:
          "let amount = ceilDiv(target * reference, (refQuote.winc * 3n) / 2n);",
      },
      {
        file: DEPOSIT,
        search: "if (forward.winc >= args.shortfallWinc) {",
        replace: "if (true as boolean) {",
      },
    ],
    expectedFailTest: "net rate: a service fee makes the reference rate optimistic",
  }),
  defect({
    clause: "net-rate / forward quote",
    key: "noForwardQuote",
    doc: "accepts the first amount without asking the service what it would credit",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "if (forward.winc >= args.shortfallWinc) {",
        replace: "if (true as boolean) {",
      },
    ],
    expectedFailTest: "net rate: a service fee makes the reference rate optimistic",
  }),
  defect({
    clause: "net-rate / forward quote",
    key: "noBuffer",
    doc: "drops the 11/10 buffer (uses 10/10)",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "shortfallWinc * STORAGE_DEPOSIT_AMOUNT_NUMERATOR,",
        replace: "shortfallWinc * STORAGE_DEPOSIT_AMOUNT_DENOMINATOR,",
      },
    ],
    expectedFailTest: "constants and rounding: ceil(shortfall × 11/10)",
  }),
  defect({
    clause: "net-rate / forward quote",
    key: "floorRounding",
    doc: "rounds the deposit amount down instead of up",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "return (a + b - 1n) / b;",
        replace: "return a / b;",
      },
    ],
    expectedFailTest: "the wallet sends ceil(shortfall × 1.1 / rate)",
  }),
  defect({
    clause: "net-rate / forward quote",
    key: "zeroRateAccepted",
    doc: "divides by a zero reference rate instead of refusing deposit_quote_unavailable",
    files: [DEPOSIT],
    patch: [
      {
        file: DEPOSIT,
        search: "if (refQuote.winc <= 0n) {",
        replace: "if (false as boolean) {",
      },
    ],
    expectedFailTest: "price endpoint down → deposit_service_unavailable; zero rate",
  }),

  // ------------------------------------------- deposit confirm mapping (EVM)
  defect({
    clause: "deposit confirm mapping",
    key: "divertFollowed",
    doc: "follows every replacement, including one that leaves the expectedTo address",
    files: [CONFIRM],
    patch: [
      {
        file: CONFIRM,
        search: "if (to != null && isAddressEqual(to, expectedTo)) {",
        replace: "if (true as boolean) {",
      },
    ],
    expectedFailTest: "replacement to expectedTo is followed; replacement elsewhere is diverted",
  }),
  defect({
    clause: "deposit confirm mapping",
    key: "cancelFollowed",
    doc: "follows a cancelling replacement instead of reporting cancelled",
    files: [CONFIRM],
    patch: [
      {
        file: CONFIRM,
        search: "cancelled = true;",
        replace: "finalHash = replacement.transaction.hash;",
      },
    ],
    expectedFailTest: "cancel (self-send, value 0) → cancelled",
  }),
  defect({
    clause: "deposit confirm mapping",
    key: "timeoutCatchAll",
    doc: "maps every wait failure (RPC errors included) to timeout",
    files: [CONFIRM],
    patch: [
      {
        file: CONFIRM,
        search:
          /if \(err instanceof WaitForTransactionReceiptTimeoutError\) \{\s*return \{ kind: "timeout" \};\s*\}\s*throw err;/,
        replace: 'return { kind: "timeout" };',
      },
    ],
    expectedFailTest: "an RPC failure is not a timeout: it propagates",
  }),
  defect({
    clause: "deposit confirm mapping",
    key: "timeoutUnmapped",
    doc: "lets the receipt-wait timeout propagate instead of mapping it to timeout",
    files: [CONFIRM],
    patch: [
      {
        file: CONFIRM,
        search:
          /if \(err instanceof WaitForTransactionReceiptTimeoutError\) \{\s*return \{ kind: "timeout" \};\s*\}\s*throw err;/,
        replace: "throw err;",
      },
    ],
    expectedFailTest: "only WaitForTransactionReceiptTimeoutError maps to timeout",
  }),
  defect({
    clause: "deposit confirm mapping",
    key: "noExplicitTimeout",
    doc: "leaves the deposit wait without the explicit timeout ceiling",
    files: [CONFIRM],
    patch: [
      {
        file: CONFIRM,
        search: /(confirmations: minConfirmations,\s*)timeout: EVM_TX_CONFIRM_TIMEOUT_MS,/,
        replace: "$1",
      },
    ],
    expectedFailTest: "source pins: expectedTo compare, timeout class only, explicit timeout",
  }),
];

// ---------------------------------------------------------------- scratch copy

/** Repo-relative module spec (no extension) → scratch-owned file. */
const OWNER_SPECS = new Map<string, OwnerFile>(
  OWNER_FILES.map((f) => [f.replace(/\.ts$/, ""), f]),
);

function resolveRepoModule(base: string): string {
  if (/\.[cm]?[jt]sx?$/.test(base) && existsSync(base)) return base;
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`scratch copy: cannot resolve ${base}`);
}

/**
 * `@/x` and relative specifiers → the scratch owner (file URL) or the
 * repository file (file URL). `fromDir` is the ORIGINAL directory of the file.
 */
function rewriteImports(src: string, fromDir: string, scratch: string): string {
  return src.replace(
    /(from\s+|import\s*\(\s*)(["'])((?:@\/|\.{1,2}\/)[^"']+)\2/g,
    (_m, lead: string, quote: string, spec: string) => {
      const abs = spec.startsWith("@/")
        ? path.join(ROOT, spec.slice(2))
        : path.resolve(fromDir, spec);
      const rel = path.relative(ROOT, abs).replace(/\.ts$/, "");
      const owner = OWNER_SPECS.get(rel);
      const target =
        owner != null
          ? path.join(scratch, owner)
          : resolveRepoModule(abs);
      return `${lead}${quote}${pathToFileURL(target).href}${quote}`;
    },
  );
}

export type ClauseScratch = {
  dir: string;
  /** The rewritten copy of the policy test (runs against the scratch owners). */
  testFile: string;
  dispose: () => void;
};

/**
 * Copy the owners and the policy test into `os.tmpdir()` (mirroring the
 * repository layout), apply `defect` (or nothing, for the negative control).
 */
export function stageClauseScratch(defect: ClauseDefect | null): ClauseScratch {
  const dir = mkdtempSync(
    path.join(tmpdir(), `kargain-clause-${defect?.key ?? "control"}-`),
  );
  try {
    symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
    writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');

    if (defect != null) {
      const declared = new Set<OwnerFile>(defect.files);
      const touched = new Set<OwnerFile>(defect.patch.map((e) => e.file));
      for (const f of touched) {
        if (!declared.has(f)) {
          throw new Error(`${defect.key}: patch edits ${f}, not listed in files`);
        }
      }
      for (const f of declared) {
        if (!touched.has(f)) {
          throw new Error(`${defect.key}: files lists ${f}, no edit lands there`);
        }
      }
    }

    for (const file of OWNER_FILES) {
      let src = readFileSync(path.join(ROOT, file), "utf8");
      for (const edit of defect?.patch ?? []) {
        if (edit.file !== file) continue;
        src = replaceAnchored(src, edit.search, edit.replace, edit.count ?? 1);
      }
      const out = path.join(dir, file);
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(
        out,
        rewriteImports(src, path.dirname(path.join(ROOT, file)), dir),
      );
    }

    const testOut = path.join(dir, POLICY_TEST);
    mkdirSync(path.dirname(testOut), { recursive: true });
    writeFileSync(
      testOut,
      rewriteImports(
        readFileSync(path.join(ROOT, POLICY_TEST), "utf8"),
        path.dirname(path.join(ROOT, POLICY_TEST)),
        dir,
      ),
    );

    // Source-pin tests read sibling files of the owners by repository path.
    for (const extra of [
      "lib/web3/evm-write-lifecycle.ts",
      "lib/storage/storage-deposit-record.ts",
    ]) {
      const out = path.join(dir, extra);
      mkdirSync(path.dirname(out), { recursive: true });
      cpSync(path.join(ROOT, extra), out);
    }

    return {
      dir,
      testFile: testOut,
      dispose: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
