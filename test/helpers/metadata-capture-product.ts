/**
 * One scenario set, one property check, for the product vinCheck and buy-risk
 * chain (ADR 0020 §d). The product is `attachVinChecks` (src/lib/
 * ponder-passport-entity.ts) feeding `needsBuyRiskAck` (lib/passport/
 * trust-signals.ts). A planted defect is a `VinCheckProduct` that replaces one
 * part of that chain and is judged by the same `judgeVinCheckProduct`.
 */

import type pg from "pg";

import type { VinCheck } from "../../lib/passport/vin-check.ts";
import { needsBuyRiskAck } from "../../lib/passport/trust-signals.ts";
import {
  attachVinChecks,
  buildPassportEntityUnionSubquery,
  type PassportEntityPgRow,
  type VinCheckAttachArgs,
} from "../../src/lib/ponder-passport-entity.ts";
import {
  createEntityPgPoolForTests,
  entityRow,
  type PassportDocumentFixture,
} from "../fixtures/entity-pg-pool.ts";
import { FIXTURE_NAMESPACE } from "../fixtures/svm-ingest/fixture-block.ts";

const HUB = 84532;
const SPOKE = 11155111;

/** The two EVM namespaces come first: narrowing to one of them is a plant. */
const NAMESPACES = [HUB, SPOKE, FIXTURE_NAMESPACE] as const;

const uri = (n: string) => `ar://${n.padEnd(43, "x")}`;

/** What the chain must say about one passport, and what the buyer is asked. */
export type VinCheckScenario = {
  id: string;
  /** Why this row is in the set — the defect it exists to catch. */
  catches: string;
  expected: VinCheck;
  /** Buy-risk acknowledgment for a VERIFIED passport with this vinCheck. */
  expectedBuyRiskAck: boolean;
};

const SCENARIOS: readonly VinCheckScenario[] = [
  {
    id: "dup-a",
    catches: "duplicate within one namespace",
    expected: "duplicate",
    expectedBuyRiskAck: true,
  },
  {
    id: "dup-b",
    catches: "duplicate within one namespace",
    expected: "duplicate",
    expectedBuyRiskAck: true,
  },
  {
    id: "hub-cross",
    catches: "EVM scope narrowed to one namespace",
    expected: "duplicate",
    expectedBuyRiskAck: true,
  },
  {
    id: "spoke-cross",
    catches: "EVM scope narrowed to one namespace",
    expected: "duplicate",
    expectedBuyRiskAck: true,
  },
  {
    id: "single",
    catches: "self counted as duplicate",
    expected: "no_duplicate_found",
    expectedBuyRiskAck: false,
  },
  {
    id: "svm-same-vin",
    catches: "VM scope dropped",
    expected: "no_duplicate_found",
    expectedBuyRiskAck: false,
  },
  {
    id: "no-doc",
    catches: "unknown read as no duplicate",
    expected: "unknown",
    expectedBuyRiskAck: true,
  },
  {
    id: "no-vin",
    catches: "unknown read as no duplicate",
    expected: "unknown",
    expectedBuyRiskAck: true,
  },
];

const PASSPORTS = [
  entityRow({ id: "dup-a", chainId: HUB, status: "VERIFIED", tokenUri: uri("a") }),
  entityRow({ id: "dup-b", chainId: HUB, status: "VERIFIED", tokenUri: uri("b") }),
  entityRow({ id: "hub-cross", chainId: HUB, status: "VERIFIED", tokenUri: uri("c") }),
  entityRow({ id: "spoke-cross", chainId: SPOKE, status: "VERIFIED", tokenUri: uri("d") }),
  entityRow({ id: "single", chainId: HUB, status: "VERIFIED", tokenUri: uri("e") }),
  entityRow({ id: "no-doc", chainId: HUB, status: "VERIFIED", tokenUri: uri("f") }),
  entityRow({ id: "no-vin", chainId: HUB, status: "VERIFIED", tokenUri: uri("g") }),
  entityRow({
    id: "svm-same-vin",
    chainId: FIXTURE_NAMESPACE,
    status: "VERIFIED",
    tokenUri: uri("h"),
  }),
];

const DOCUMENTS: PassportDocumentFixture[] = [
  { namespace: HUB, uri: uri("a"), vin: "VIN-DUP" },
  { namespace: HUB, uri: uri("b"), vin: "VIN-DUP" },
  { namespace: HUB, uri: uri("c"), vin: "VIN-CROSS" },
  { namespace: SPOKE, uri: uri("d"), vin: "VIN-CROSS" },
  { namespace: HUB, uri: uri("e"), vin: "VIN-SINGLE" },
  { namespace: HUB, uri: uri("g"), vin: null },
  { namespace: FIXTURE_NAMESPACE, uri: uri("h"), vin: "VIN-DUP" },
];

/** The chain under judgement: vinCheck attachment, then the buy-risk rule. */
export type VinCheckProduct = {
  attach: (
    raws: readonly PassportEntityPgRow[],
    args: VinCheckAttachArgs,
  ) => Promise<Array<{ id: string; vinCheck: VinCheck }>>;
  needsBuyRiskAck: typeof needsBuyRiskAck;
};

export const PRODUCT: VinCheckProduct = {
  attach: attachVinChecks,
  needsBuyRiskAck,
};

export type VinCheckFixture = {
  pool: pg.Pool;
  raws: PassportEntityPgRow[];
  args: VinCheckAttachArgs;
};

/** Seed the scenario set and read the raw union rows the loaders feed to attach. */
export async function buildVinCheckFixture(): Promise<VinCheckFixture> {
  const evmPassports = PASSPORTS.filter((p) => p.chainId !== FIXTURE_NAMESPACE);
  const svmPassports = PASSPORTS.filter((p) => p.chainId === FIXTURE_NAMESPACE);
  const { pool } = await createEntityPgPoolForTests({
    evmPassports,
    svmPassports,
    documents: DOCUMENTS,
  });
  const namespaces = [...NAMESPACES];
  const res = await pool.query<PassportEntityPgRow>(
    `SELECT * FROM ${buildPassportEntityUnionSubquery(namespaces, true)} AS u`,
    [namespaces],
  );
  return { pool, raws: res.rows, args: { namespaces, includeSvm: true, pool } };
}

/**
 * The one property check. Returns one violation per scenario the product gets
 * wrong; an empty list means the product holds. A set that is empty, or that
 * does not cover all three verdicts, is itself a violation — never green over
 * nothing.
 */
export async function judgeVinCheckProduct(
  product: VinCheckProduct,
  fixture: VinCheckFixture,
): Promise<string[]> {
  const violations: string[] = [];
  const verdicts = new Set(SCENARIOS.map((s) => s.expected));
  if (verdicts.size !== 3) violations.push("scenario set misses a verdict");

  const rows = await product.attach(fixture.raws, fixture.args);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const s of SCENARIOS) {
    const row = byId.get(s.id);
    if (!row) {
      violations.push(`${s.id}: row missing (${s.catches})`);
      continue;
    }
    if (row.vinCheck !== s.expected) {
      violations.push(
        `${s.id}: vinCheck ${row.vinCheck}, expected ${s.expected} (${s.catches})`,
      );
    }
    const ack = product.needsBuyRiskAck({
      passportStatus: "VERIFIED",
      vinCheck: row.vinCheck,
    });
    if (ack !== s.expectedBuyRiskAck) {
      violations.push(
        `${s.id}: buy-risk ack ${ack}, expected ${s.expectedBuyRiskAck} (${s.catches})`,
      );
    }
  }
  return violations;
}

type CountRow = { vin: string; is_svm: boolean; total: number };

/** Production attach, with the COUNT result seen through a planted defect. */
function throughCounts(
  transform: (rows: CountRow[]) => CountRow[],
): VinCheckProduct["attach"] {
  return (raws, args) =>
    attachVinChecks(raws, {
      ...args,
      pool: {
        query: async (sql: string, params: unknown[]) => {
          const res = await args.pool.query<CountRow>(sql, params);
          return { ...res, rows: transform(res.rows) };
        },
      } as unknown as pg.Pool,
    });
}

/** Planted: unknown is read as "no duplicate" (the old duplicateVin:false). */
export const plantedUnknownAsNoDuplicate: VinCheckProduct = {
  ...PRODUCT,
  attach: async (raws, args) =>
    (await attachVinChecks(raws, args)).map((r) => ({
      ...r,
      vinCheck: r.vinCheck === "unknown" ? "no_duplicate_found" : r.vinCheck,
    })),
};

/** Planted: the buy-risk rule ignores unknown. */
export const plantedBuyRiskIgnoresUnknown: VinCheckProduct = {
  ...PRODUCT,
  needsBuyRiskAck: (input) =>
    input.passportStatus === "UNVERIFIED" ||
    input.passportStatus === "DISPUTED" ||
    input.vinCheck === "duplicate",
};

/** Planted: EVM and SVM counts merged — a VIN counts on every VM. */
export const plantedVmScopeDropped: VinCheckProduct = {
  ...PRODUCT,
  attach: throughCounts((rows) => {
    const perVin = new Map<string, number>();
    for (const r of rows) {
      perVin.set(r.vin, (perVin.get(r.vin) ?? 0) + Number(r.total));
    }
    return [...perVin].flatMap(([vin, total]) => [
      { vin, is_svm: false, total },
      { vin, is_svm: true, total },
    ]);
  }),
};

/** Planted: the passport under check is counted as its own duplicate. */
export const plantedSelfCounted: VinCheckProduct = {
  ...PRODUCT,
  attach: throughCounts((rows) =>
    rows.map((r) => ({ ...r, total: Number(r.total) + 1 })),
  ),
};

/** Planted: the EVM scope is narrowed to the first namespace. */
export const plantedEvmScopeNarrowed: VinCheckProduct = {
  ...PRODUCT,
  attach: (raws, args) =>
    attachVinChecks(raws, {
      ...args,
      namespaces: args.namespaces.slice(0, 1),
    }),
};
