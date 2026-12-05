/**
 * Planted defects for the storage automaton port test.
 *
 * Each defect is a source patch to a REAL owner module. The owner is copied
 * into a scratch directory under `os.tmpdir()` — never into the repository —
 * its `@/` imports are rewritten to the repository, the patch is applied to
 * the copy, and the copy is imported. Product code carries no defect switch.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { PortOwners, PropertyId } from "@/test/helpers/storage-port-sim-harness";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const OWNER_FILES = {
  deposit: "lib/storage/storage-deposit.ts",
  upload: "lib/storage/storage-upload.ts",
  ports: "lib/storage/storage-deposit-ports.ts",
} as const;

type OwnerKey = keyof typeof OWNER_FILES;
type OwnerSources = Record<OwnerKey, string>;

/** Replace exactly `count` occurrences; the anchor must exist, or the patch is stale. */
function replace(
  src: string,
  from: string | RegExp,
  to: string,
  count = 1,
): string {
  const pattern =
    typeof from === "string"
      ? new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")
      : new RegExp(from.source, from.flags.includes("g") ? from.flags : `${from.flags}g`);
  const found = src.match(pattern)?.length ?? 0;
  if (found !== count) {
    throw new Error(
      `planted-defect anchor matched ${found}x, expected ${count}x: ${String(from).slice(0, 90)}`,
    );
  }
  return src.replace(pattern, () => to);
}

export type PlantedDefect = {
  key: string;
  property: PropertyId;
  /** What the defect does, in the owner's terms. */
  doc: string;
  /** Owner module the patch lands in. */
  owner: OwnerKey;
  patch: (sources: OwnerSources) => OwnerSources;
};

const deposit = (
  key: string,
  property: PropertyId,
  doc: string,
  edit: (src: string) => string,
): PlantedDefect => ({
  key,
  property,
  doc,
  owner: "deposit",
  patch: (s) => ({ ...s, deposit: edit(s.deposit) }),
});

export const PLANTED_DEFECTS: readonly PlantedDefect[] = [
  deposit(
    "clearOnBalance",
    "P2",
    "clears the open deposit record as soon as the service balance covers the job",
    (src) =>
      replace(
        src,
        'if (balance.kind === "winc" && balance.winc >= requiredWinc) {\n      // `balance` only when this call saw no deposit entry at all.\n      const metBy: StorageCreditMetBy =\n        hadOpenEntry || ctx.creditedThisCall || sendCount > 0\n          ? "deposit"\n          : "balance";\n      return { kind: "ok", notices: ctx.notices, metBy };\n    }',
        `if (balance.kind === "winc" && balance.winc >= requiredWinc) {
      for (const slot of slots) clearStorageDepositRecord(ctx.store, slot.key);
      // \`balance\` only when this call saw no deposit entry at all.
      const metBy: StorageCreditMetBy =
        hadOpenEntry || ctx.creditedThisCall || sendCount > 0
          ? "deposit"
          : "balance";
      return { kind: "ok", notices: ctx.notices, metBy };
    }`,
      ),
  ),
  deposit(
    "clearOnSubmitPending",
    "P1",
    "treats the service's pendingTransaction answer as done and clears the record",
    (src) =>
      replace(
        src,
        'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }',
        `if (answer.kind === "creditedTransaction") {
    ctx.creditedThisCall = true;
    return { kind: "clear" };
  }
  if (answer.kind === "pendingTransaction") return { kind: "clear" };`,
      ),
  ),
  deposit(
    "clearOnNotSeen",
    "P2",
    "clears the record when the service has not seen the transaction yet (notFound)",
    (src) =>
      replace(
        src,
        'if (answer.kind === "creditedTransaction") {\n    ctx.creditedThisCall = true;\n    return { kind: "clear" };\n  }',
        `if (answer.kind === "creditedTransaction") {
    ctx.creditedThisCall = true;
    return { kind: "clear" };
  }
  if (answer.kind === "notFound") return { kind: "clear" };`,
      ),
  ),
  deposit(
    "noIntent",
    "P1",
    "writes no intent before the wallet prompt (EVM and SVM)",
    (src) => replace(src, "persist(ctx.store, ctx.primaryKey, intent);", "", 2),
  ),
  deposit(
    "noLock",
    "P1",
    "runs the critical section without the cross-tab lock",
    (src) =>
      replace(
        src,
        /return await locks\.request\(primaryKey, \(\) =>\s*criticalSection\(\{ ctx, account, requiredWinc: args\.requiredWinc \}\),\s*\);/,
        "return await criticalSection({ ctx, account, requiredWinc: args.requiredWinc });",
      ),
  ),
  {
    key: "resignOnRetry",
    property: "P5",
    doc: "re-signs the data item before the retry instead of re-posting the same bytes",
    owner: "upload",
    patch: (s) => {
      let up = s.upload;
      up = replace(up, "  type DataItem,\n} from \"@dha-team/arbundles/web\";", "  DataItem,\n} from \"@dha-team/arbundles/web\";");
      up = replace(
        up,
        "  const signer = signerResult.signer;",
        `  const signer = signerResult.signer;
  (globalThis as { __scratchSigner?: StorageDataItemSigner }).__scratchSigner = signer;`,
      );
      up = replace(
        up,
        "    if (askStatusFirst) {",
        `    if (askStatusFirst) {
      const scratchSigner = (globalThis as { __scratchSigner?: StorageDataItemSigner }).__scratchSigner!;
      const old = new DataItem(Buffer.from(item.bytes));
      const fresh = createData(old.rawData, scratchSigner, { tags: old.tags });
      await fresh.sign(scratchSigner);
      item.id = fresh.id;
      item.bytes = fresh.getRaw();
    }
    if (askStatusFirst) {`,
      );
      return { ...s, upload: up };
    },
  },
  {
    key: "noStatusCheck",
    property: "P3",
    doc: "re-posts after an ambiguous answer without asking /status first",
    owner: "upload",
    patch: (s) => ({
      ...s,
      upload: replace(s.upload, "    if (askStatusFirst) {", "    if (false && askStatusFirst) {"),
    }),
  },
  {
    key: "intentMatchAny",
    property: "P1",
    doc: "EVM intent recovery accepts any payer tx at a later nonce, not only the deposit",
    owner: "ports",
    patch: (s) => ({
      ...s,
      ports: replace(
        s.ports,
        /paysTarget\(tx, to, value\) &&\s*tx\.value === value &&\s*/,
        "",
      ),
    }),
  },
  deposit(
    "grossRate",
    "P2",
    "sizes the deposit from the pre-fee rate and skips the forward-quote check",
    (src) => {
      let out = replace(
        src,
        "let amount = ceilDiv(target * reference, refQuote.winc);",
        "let amount = ceilDiv(target * reference, (refQuote.winc * 3n) / 2n);",
      );
      out = replace(out, "if (forward.winc >= args.shortfallWinc) {", "if (true) {");
      return out;
    },
  ),
  deposit(
    "svmPrematureNotSent",
    "P2",
    "declares an SVM intent not sent before lastValidBlockHeight has passed",
    (src) =>
      replace(
        src,
        /search\.kind === "none" &&\s*height > BigInt\(record\.lastValidBlockHeight\)/,
        'search.kind === "none"',
      ),
  ),
  {
    key: "cancelAtOneConf",
    property: "P2",
    doc: "EVM confirm declares a deposit cancelled on a replacement that is not finalized",
    owner: "ports",
    patch: (s) => ({
      ...s,
      ports: replace(
        s.ports,
        "if (replacement == null || replacement.block > finalizedBlock) {",
        "if (replacement == null) {",
      ),
    }),
  },
  {
    key: "noWait",
    property: "P4",
    doc: "ends the job on a pending deposit instead of waiting with the signed bytes",
    owner: "upload",
    patch: (s) => ({
      ...s,
      upload: replace(
        s.upload,
        "if (elapsedMs >= depositWaitMs) {",
        "if (true) {",
      ),
    }),
  },
];

// ---------------------------------------------------------------- scratch copy

const SIBLINGS: Record<string, string> = {
  "lib/storage/storage-deposit": "./storage-deposit.ts",
  "lib/storage/storage-upload": "./storage-upload.ts",
  "lib/storage/storage-deposit-ports": "./storage-deposit-ports.ts",
};

function resolveRepoModule(spec: string): string {
  const base = path.join(ROOT, spec);
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`scratch copy: cannot resolve @/${spec}`);
}

/** `@/x` → the sibling scratch copy, or the repository file by file URL. */
function rewriteImports(src: string): string {
  return src.replace(
    /(from\s+|import\s*\(\s*)(["'])@\/([^"']+)\2/g,
    (_m, lead: string, quote: string, spec: string) => {
      const sibling = SIBLINGS[spec];
      if (sibling != null) return `${lead}${quote}${sibling}${quote}`;
      return `${lead}${quote}${pathToFileURL(resolveRepoModule(spec)).href}${quote}`;
    },
  );
}

export type Scratch = {
  dir: string;
  owners: PortOwners;
  dispose: () => void;
};

/**
 * Copy the three storage owners into `os.tmpdir()`, apply `defect` (or nothing,
 * for the negative control), and import the copies.
 */
export async function loadScratchOwners(
  defect: PlantedDefect | null,
): Promise<Scratch> {
  const dir = mkdtempSync(path.join(tmpdir(), `kargain-storage-${defect?.key ?? "control"}-`));
  try {
    symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
    writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');

    let sources = Object.fromEntries(
      (Object.keys(OWNER_FILES) as OwnerKey[]).map((k) => [
        k,
        readFileSync(path.join(ROOT, OWNER_FILES[k]), "utf8"),
      ]),
    ) as OwnerSources;
    if (defect != null) sources = defect.patch(sources);

    for (const k of Object.keys(OWNER_FILES) as OwnerKey[]) {
      writeFileSync(
        path.join(dir, path.basename(OWNER_FILES[k])),
        rewriteImports(sources[k]),
      );
    }

    const load = (name: string) => import(pathToFileURL(path.join(dir, name)).href);
    const [dep, up, ports] = await Promise.all([
      load("storage-deposit.ts"),
      load("storage-upload.ts"),
      load("storage-deposit-ports.ts"),
    ]);
    return {
      dir,
      owners: {
        ensureStorageCredit: dep.ensureStorageCredit,
        runStorageUploadJob: up.runStorageUploadJob,
        createEvmStorageDepositPorts: ports.createEvmStorageDepositPorts,
      },
      dispose: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
