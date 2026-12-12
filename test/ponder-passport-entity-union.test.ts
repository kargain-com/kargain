/**
 * Live UNION + ordering + aggregate proofs for passport entity (S7c-4).
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

import { replaceBigInts } from "ponder";

import {
  buildPassportEntityUnionSubquery,
  loadPassportEntitiesBrowse,
  loadPassportEntitiesByOwner,
  loadPassportEntityById,
  loadPassportEntityStatusCounts,
  resolveIncludeSvmProjection,
  type PassportChainFactsRow,
} from "../src/lib/ponder-passport-entity.js";
import {
  createEntityPgPoolForTests,
  type PassportDocumentFixture,
} from "./fixtures/entity-pg-pool.js";
import {
  naivePerSideEntityBrowse,
  naivePerSideStatusCounts,
} from "./fixtures/entity-union-helpers.js";
import {
  FIXTURE_NAMESPACE,
  FIXTURE_TOKEN_ID,
} from "./fixtures/svm-ingest/fixture-block.js";

const HUB = 84532;
const tokenId = FIXTURE_TOKEN_ID.toString();
const NS = [HUB, FIXTURE_NAMESPACE];
const OWNER = "0xowner0000000000000000000000000000000001";
const SVM_URI = "ar://svm-fixture-document";

const documents: PassportDocumentFixture[] = [
  {
    namespace: FIXTURE_NAMESPACE,
    uri: SVM_URI,
    make: "Fixture",
    model: "SVM",
    vin: "SVMFIXTUREVIN001",
  },
];

function entityRow(
  args: Partial<PassportChainFactsRow> &
    Pick<PassportChainFactsRow, "id" | "chainId" | "status">,
): PassportChainFactsRow {
  return {
    entityOrigin: "minted",
    owner: OWNER,
    verifier: "",
    verifiedAt: 0n,
    tokenUri: "",
    lastDisputer: "",
    disputeReason: "",
    disputeWithdrawnAt: 0n,
    lastVerificationResetAt: 0n,
    lastMetadataChangeAt: 0n,
    verificationResetCount: 0,
    hadDispute: false,
    lastDisputeResolvedAt: 0n,
    lastDisputeTerminal: "",
    disputeOpenedAt: 0n,
    disputeDeposit: null,
    createdAt: 1000n,
    updatedAt: 1000n,
    ...args,
  };
}

function jsonBody<T>(value: T): T {
  return replaceBigInts(value, (v) => String(v)) as T;
}

describe("ponder passport entity union", () => {
  const evmPassports = [
    entityRow({
      id: "evm-1",
      chainId: HUB,
      status: "UNVERIFIED",
      createdAt: 4000n,
    }),
    entityRow({
      id: "evm-2",
      chainId: HUB,
      status: "VERIFIED",
      createdAt: 2000n,
      verifier: "0xverifier00000000000000000000000000000001",
      verifiedAt: 2000n,
    }),
  ];

  const svmPassports = [
    entityRow({
      id: tokenId,
      chainId: FIXTURE_NAMESPACE,
      status: "DISPUTED",
      owner: "SvmOwnerBase58Fixture",
      createdAt: 3000n,
      tokenUri: SVM_URI,
    }),
    entityRow({
      id: "svm-2",
      chainId: FIXTURE_NAMESPACE,
      status: "VERIFIED",
      createdAt: 5000n,
      verifier: "0xverifier00000000000000000000000000000001",
      verifiedAt: 5000n,
    }),
  ];

  const ns = { namespaces: NS };

  let pool: Awaited<ReturnType<typeof createEntityPgPoolForTests>>["pool"];

  before(async () => {
    ({ pool } = await createEntityPgPoolForTests({ evmPassports, svmPassports, documents }));
  });

  it("UNION SQL is a single statement with UNION ALL", () => {
    const sql = buildPassportEntityUnionSubquery(NS, true);
    assert.match(sql, /UNION ALL/);
    assert.doesNotMatch(sql, /;\s*SELECT/);
  });

  it("union relation carries has_document and no vinCheck subquery", () => {
    const sql = buildPassportEntityUnionSubquery(NS, true);
    assert.match(sql, /AS has_document/);
    assert.doesNotMatch(sql, /vin_check|vin_other/);
  });

  it("product default always includes the SVM UNION arm", () => {
    assert.equal(resolveIncludeSvmProjection(), true);
    assert.match(
      buildPassportEntityUnionSubquery(NS, resolveIncludeSvmProjection()),
      /UNION ALL/,
    );
  });

  it("live union returns SVM-born row by tokenId", async () => {
    const row = await loadPassportEntityById(tokenId, ns, pool);
    assert.ok(row);
    assert.equal(row!.chainId, FIXTURE_NAMESPACE);
    assert.equal(row!.make, "Fixture");
  });

  it("profile owner inventory spans SVM arm", async () => {
    const rows = await loadPassportEntitiesByOwner(
      "SvmOwnerBase58Fixture",
      ns,
      pool,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, tokenId);
  });

  it("ordering: naive per-side sort differs from union ORDER BY", async () => {
    const unioned = await loadPassportEntitiesBrowse(
      { verifiedFirst: true, limit: 3, offset: 0 },
      ns,
      pool,
    );
    const naive = naivePerSideEntityBrowse(
      { evmPassports, svmPassports },
      {
        namespaces: NS,
        verifiedFirst: true,
        limit: 3,
        offset: 0,
      },
    );

    assert.notDeepEqual(
      unioned.rows.map((r) => r.id),
      naive.map((r) => r.id),
    );
    assert.deepEqual(
      unioned.rows.map((r) => r.id),
      ["svm-2", "evm-2", "evm-1"],
    );
  });

  it("aggregate: per-side status fold can differ from union groupBy", async () => {
    const naive = naivePerSideStatusCounts({ evmPassports, svmPassports }, {
      namespaces: NS,
    });
    const unioned = await loadPassportEntityStatusCounts(ns, pool);
    assert.deepEqual(naive, unioned);

    const skewedSvm = [
      ...svmPassports,
      entityRow({
        id: "svm-dup-status",
        chainId: FIXTURE_NAMESPACE,
        status: "VERIFIED",
        createdAt: 6000n,
      }),
    ];
    const skewedPool = (
      await createEntityPgPoolForTests({
        evmPassports,
        svmPassports: skewedSvm,
        documents,
      })
    ).pool;
    const unionCorrect = await loadPassportEntityStatusCounts(
      ns,
      skewedPool,
    );
    assert.equal(unionCorrect.VERIFIED, 3);
  });

  it("negative control: omitting SVM arm drops SVM row", async () => {
    const row = await loadPassportEntityById(
      tokenId,
      { namespaces: NS, includeSvmProjection: false },
      pool,
    );
    assert.equal(row, null);
  });

  it("EVM-only baseline JSON identity when SVM projection is empty", async () => {
    const emptySvmPool = (
      await createEntityPgPoolForTests({ evmPassports, svmPassports: [], documents })
    ).pool;
    const withSvmPool = (
      await createEntityPgPoolForTests({ evmPassports, svmPassports, documents })
    ).pool;

    const baseline = await loadPassportEntityById(
      "evm-2",
      { namespaces: [HUB], includeSvmProjection: false },
      emptySvmPool,
    );
    const emptyUnion = await loadPassportEntityById(
      "evm-2",
      { namespaces: [HUB] },
      emptySvmPool,
    );
    const populated = await loadPassportEntityById(
      tokenId,
      ns,
      withSvmPool,
    );

    assert.equal(
      JSON.stringify(jsonBody(baseline)),
      JSON.stringify(jsonBody(emptyUnion)),
    );
    assert.notEqual(baseline?.id, populated?.id);
  });
});

describe("ponder passport entity document join", () => {
  const uri = (n: string) => `ar://${n.padEnd(43, "x")}`;
  const evmPassports = [
    entityRow({ id: "dup-a", chainId: HUB, status: "UNVERIFIED", tokenUri: uri("a") }),
    entityRow({ id: "dup-b", chainId: HUB, status: "UNVERIFIED", tokenUri: uri("b") }),
    entityRow({ id: "single", chainId: HUB, status: "UNVERIFIED", tokenUri: uri("c") }),
    entityRow({ id: "no-doc", chainId: HUB, status: "UNVERIFIED", tokenUri: uri("d") }),
    entityRow({ id: "no-vin", chainId: HUB, status: "UNVERIFIED", tokenUri: uri("e") }),
    entityRow({
      id: "pre",
      chainId: HUB,
      status: "UNVERIFIED",
      entityOrigin: "pre_mint",
      tokenUri: uri("f"),
    }),
  ];
  const svmPassports = [
    entityRow({
      id: "svm-same-vin",
      chainId: FIXTURE_NAMESPACE,
      status: "UNVERIFIED",
      tokenUri: uri("g"),
    }),
  ];
  const docs: PassportDocumentFixture[] = [
    { namespace: HUB, uri: uri("a"), vin: "VINDUP", make: "Audi", model: "A4", year: 2019, coverPhotoUri: "ar://cover", locationLabel: "Lyon",
      fields: { mileageKm: 12000, fuelType: "petrol", colour: "red", location: { placeId: "p1", countryCode: "FR" } } },
    { namespace: HUB, uri: uri("b"), vin: "VINDUP" },
    { namespace: HUB, uri: uri("c"), vin: "VINSINGLE" },
    { namespace: HUB, uri: uri("e"), vin: null },
    { namespace: HUB, uri: uri("f"), vin: "VINSINGLE" },
    { namespace: FIXTURE_NAMESPACE, uri: uri("g"), vin: "VINDUP" },
  ];
  const ns = { namespaces: NS };

  let pool: Awaited<ReturnType<typeof createEntityPgPoolForTests>>["pool"];

  before(async () => {
    ({ pool } = await createEntityPgPoolForTests({
      evmPassports,
      svmPassports,
      documents: docs,
    }));
  });

  async function vinCheckOf(id: string) {
    return (await loadPassportEntityById(id, ns, pool))?.vinCheck;
  }

  it("document fields come from the join, never from chain tables", async () => {
    const row = await loadPassportEntityById("dup-a", ns, pool);
    assert.equal(row?.make, "Audi");
    assert.equal(row?.model, "A4");
    assert.equal(row?.year, 2019);
    assert.equal(row?.vin, "VINDUP");
    assert.equal(row?.coverPhotoUri, "ar://cover");
    assert.equal(row?.locationLabel, "Lyon");
    assert.equal(row?.mileageKm, 12000);
    assert.equal(row?.fuelType, "petrol");
    assert.equal(row?.colour, "red");
    assert.equal(row?.locationPlaceId, "p1");
    assert.equal(row?.locationCountryCode, "FR");
  });

  it("no document reads empty fields, not a guessed value", async () => {
    const row = await loadPassportEntityById("no-doc", ns, pool);
    assert.equal(row?.make, "");
    assert.equal(row?.year, 0);
    assert.equal(row?.mileageKm, 0);
  });

  it("vinCheck: duplicate within one VM scope", async () => {
    assert.equal(await vinCheckOf("dup-a"), "duplicate");
    assert.equal(await vinCheckOf("dup-b"), "duplicate");
  });

  it("vinCheck: same VIN across VMs is not a duplicate", async () => {
    assert.equal(await vinCheckOf("svm-same-vin"), "no_duplicate_found");
  });

  it("vinCheck: a unique VIN reads no_duplicate_found", async () => {
    assert.equal(await vinCheckOf("single"), "no_duplicate_found");
  });

  it("vinCheck: a pre_mint passport is not counted against minted ones", async () => {
    assert.equal(await vinCheckOf("single"), "no_duplicate_found");
    assert.equal(await vinCheckOf("pre"), "duplicate");
  });

  it("vinCheck: unknown without a document or without a VIN", async () => {
    assert.equal(await vinCheckOf("no-doc"), "unknown");
    assert.equal(await vinCheckOf("no-vin"), "unknown");
  });

  it("negative control: without the document join the duplicate is not seen", async () => {
    const { pool: bare } = await createEntityPgPoolForTests({
      evmPassports,
      svmPassports,
    });
    assert.equal(
      (await loadPassportEntityById("dup-a", ns, bare))?.vinCheck,
      "unknown",
    );
  });

  it("list loaders carry the same joined fields and vinCheck", async () => {
    const rows = await loadPassportEntitiesByOwner(OWNER, ns, pool);
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get("dup-b")?.vinCheck, "duplicate");
    assert.equal(byId.get("dup-a")?.make, "Audi");
  });
});
