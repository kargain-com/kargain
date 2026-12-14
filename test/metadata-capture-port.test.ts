/**
 * Metadata capture port (ADR 0020 §b/§c): product green with crash after every
 * write; Acceptance planted transport defects turn red.
 * Requires Postgres — METADATA_CAPTURE_DATABASE_URL or harness on :55434.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { proveMetadataDocument } from "@/lib/metadata-capture/ans104-proof";
import { createHttpCaptureWorld } from "@/lib/metadata-capture/http-gateway";
import {
  CaptureCrash,
  fetchProvenDocument,
  productMetadataCapture,
  resetCaptureAttempts,
} from "@/lib/metadata-capture/run-pass";
import { applyMetadataCaptureSchema as applyProductSchema } from "@/lib/metadata-capture/schema";
import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

import {
  readHarnessPassport,
  RECORDED_IDS,
} from "./fixtures/ar-gateway-metadata/index.ts";
import { PLANTED_CAPTURE_DEFECTS } from "./helpers/metadata-capture-defects.ts";
import type { PendingUri } from "./helpers/metadata-capture-port.ts";
import { checkProperty } from "./helpers/metadata-capture-property-check.ts";
import {
  referenceMetadataCapture,
  resetCaptureAttempts as resetReferenceCaptureAttempts,
} from "./helpers/metadata-capture-reference.ts";
import {
  applyMetadataCaptureSchema,
  dropMetadataCaptureSchema,
  METADATA_SCHEMA,
} from "./helpers/metadata-capture-schema.ts";
import {
  createRecordedFetch,
  worldFromRecorded,
  type MetadataCaptureWorld,
} from "./helpers/metadata-capture-sim.ts";
import {
  HARNESS_GATEWAY,
  HARNESS_NAMESPACE,
  harnessPassportRoutes,
  harnessPassportUri,
  singleGatewayMap,
  worldMixedSource,
  worldWithHarnessPassport,
  worldWithHarnessType4,
  worldWithRecordedMainnetItem,
  worldWithRqbk,
} from "./helpers/metadata-capture-world.ts";

const DATABASE_URL =
  process.env.METADATA_CAPTURE_DATABASE_URL?.trim() ||
  "postgresql://test:test@127.0.0.1:55434/kargain_test";

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

function pendingType3(): PendingUri[] {
  return [
    {
      kind: "passport",
      namespace: HARNESS_NAMESPACE,
      uri: harnessPassportUri("type3"),
      becameCurrentAtSec: null,
    },
  ];
}

function pendingRqbk(): PendingUri[] {
  return [
    {
      kind: "passport",
      namespace: HARNESS_NAMESPACE,
      uri: `ar://${RECORDED_IDS.type3Sandbox84532}`,
      becameCurrentAtSec: null,
    },
  ];
}

function pendingType4(): PendingUri[] {
  return [
    {
      kind: "passport",
      namespace: HARNESS_NAMESPACE,
      uri: harnessPassportUri("type4"),
      becameCurrentAtSec: null,
    },
  ];
}

const realCapture = {
  runPass: (
    pool: pg.Pool,
    world: MetadataCaptureWorld,
    pending: readonly PendingUri[],
    opts?: { crashAfter?: number },
  ) => productMetadataCapture.runPass(pool, world, pending, opts),
};
void referenceMetadataCapture;

describe("metadata capture port", async () => {
  const reachable = await canConnect(DATABASE_URL);
  if (!reachable) {
    it("SKIP — no Postgres at METADATA_CAPTURE_DATABASE_URL / 127.0.0.1:55434", () => {
      assert.fail(
        "metadata capture port requires Postgres (scripts/metadata-capture-harness.sh)",
      );
    });
    return;
  }

  let pool: pg.Pool;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await dropMetadataCaptureSchema(pool);
    await applyMetadataCaptureSchema(pool);
    await applyProductSchema(pool);
  });

  after(async () => {
    await dropMetadataCaptureSchema(pool);
    await pool.end();
  });

  async function wipe(): Promise<void> {
    resetCaptureAttempts();
    resetReferenceCaptureAttempts();
    await pool.query(`TRUNCATE ${METADATA_SCHEMA}.passport_document`);
    await pool.query(`TRUNCATE ${METADATA_SCHEMA}.kar_pro_document`);
    await pool.query(`TRUNCATE ${METADATA_SCHEMA}.capture_pass`);
  }

  it("production world binds gatewaysForNamespace to the storage row", () => {
    const world = createHttpCaptureWorld();
    assert.deepEqual(
      world.gatewaysForNamespace(84532),
      captureReadGatewaysForNamespace(84532),
    );
    assert.deepEqual(world.gatewaysForNamespace(84532), ["https://ar-io.dev"]);
    assert.deepEqual(world.gatewaysForNamespace(999999), []);
  });

  it("design green: stores a proven passport document in one insert", async () => {
    await wipe();
    const world = worldWithHarnessPassport();
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(result.stored, [harnessPassportUri("type3")]);
    const rows = await pool.query(
      `SELECT vin, make, model FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].vin, "1HGBH41JXMN109186");
    assert.equal(rows.rows[0].make, "Honda");
  });

  it("Acceptance: recorded ar-io.dev RQBk answers store vin 12345678909876655", async () => {
    await wipe();
    const world = worldWithRqbk();
    const result = await realCapture.runPass(pool, world, pendingRqbk());
    assert.deepEqual(result.stored, [
      `ar://${RECORDED_IDS.type3Sandbox84532}`,
    ]);
    const rows = await pool.query(
      `SELECT vin FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rows[0].vin, "12345678909876655");
  });

  it("Acceptance: harness-minted type-4 passport stores through transport", async () => {
    await wipe();
    const world = worldWithHarnessType4();
    const result = await realCapture.runPass(pool, world, pendingType4());
    assert.deepEqual(result.stored, [harnessPassportUri("type4")]);
  });

  it("Acceptance: recorded type-3 and type-4 from turbo and arweave prove through product transport", async () => {
    const mainnetGateways = [
      "https://turbo-gateway.com",
      "https://arweave.net",
    ] as const;
    const items: Array<{ id: string; signatureType: 3 | 4 }> = [
      { id: RECORDED_IDS.type3Both, signatureType: 3 },
      { id: RECORDED_IDS.type4Turbo, signatureType: 4 },
    ];
    for (const gateway of mainnetGateways) {
      for (const item of items) {
        const world = worldWithRecordedMainnetItem({ gateway, id: item.id });
        // Sole read gateway = this mainnet gateway (storage-row shape).
        assert.deepEqual(world.gatewaysForNamespace(HARNESS_NAMESPACE), [
          gateway,
        ]);
        // Product transport: GraphQL parser + raw + proof (the pass's capture step).
        const { doc, reasons } = await fetchProvenDocument(world, item.id, [
          gateway,
        ]);
        assert.ok(
          doc,
          `${gateway} ${item.id.slice(0, 12)}: ${JSON.stringify(reasons)}`,
        );
        const proof = await proveMetadataDocument(doc.bytes, doc.header);
        assert.equal(proof.ok, true, gateway);
        assert.equal(proof.signatureType, item.signatureType, gateway);
      }
    }
  });

  it("ADR §c mixed source: header from first gateway, bytes from second", async () => {
    await wipe();
    const world = worldMixedSource();
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(result.stored, [harnessPassportUri("type3")]);
  });

  it("broken header first, good second gateway: product captures (P4)", async () => {
    await wipe();
    const world = worldWithHarnessPassport({ brokenHeaderFirst: true });
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(result.stored, [harnessPassportUri("type3")]);
  });

  it("design green: crash after every mutation then resume loses nothing durable", async () => {
    await wipe();
    const world = worldWithHarnessPassport();
    const pending = pendingType3();
    let crashAt = 0;
    for (;;) {
      try {
        await realCapture.runPass(pool, world, pending, { crashAfter: crashAt });
        break;
      } catch (err) {
        assert.ok(err instanceof CaptureCrash, String(err));
        crashAt += 1;
        assert.ok(crashAt < 20, "too many crash points");
      }
    }
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rows[0].n, 1);
  });

  it("URI outside accepted form causes no gateway attempt", async () => {
    await wipe();
    const world = worldWithHarnessPassport();
    const result = await realCapture.runPass(pool, world, [
      {
        kind: "passport",
        namespace: HARNESS_NAMESPACE,
        uri: "https://example.invalid/meta.json",
        becameCurrentAtSec: null,
      },
    ]);
    assert.deepEqual(result.stored, []);
  });

  it("body over the limit is abandoned (not stored)", async () => {
    await wipe();
    const type3 = readHarnessPassport("type3");
    const recorded = createRecordedFetch([
      {
        method: "POST",
        url: `${HARNESS_GATEWAY}/graphql`,
        graphqlRequest: type3.header.request,
        responses: [
          {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(type3.header.body),
          },
        ],
      },
      {
        method: "GET",
        url: `${HARNESS_GATEWAY}/raw/${type3.id}`,
        responses: [
          {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(METADATA_DOCUMENT_MAX_BYTES + 1),
            },
            body: type3.payload,
          },
        ],
      },
    ]);
    const world = worldFromRecorded(recorded, {
      maxBytes: METADATA_DOCUMENT_MAX_BYTES,
      gatewaysForNamespace: singleGatewayMap(),
    });
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(result.stored, []);
  });

  it("outage is not final: later pass captures when a gateway answers", async () => {
    await wipe();
    const routes = harnessPassportRoutes("type3");
    const recorded = createRecordedFetch(routes);
    recorded.enqueueFailure("POST", `${HARNESS_GATEWAY}/graphql`, {
      kind: "timeout",
    });
    const world = worldFromRecorded(recorded, {
      startMs: 0,
      gatewaysForNamespace: singleGatewayMap(),
    });
    const first = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(first.stored, []);
    world.clock.advanceMs(60_000);
    const second = await realCapture.runPass(pool, world, pendingType3());
    assert.ok(second.stored.length >= 1);
  });

  it("second insert of the same key is a no-op", async () => {
    await wipe();
    const world = worldWithHarnessPassport();
    await realCapture.runPass(pool, world, pendingType3());
    const second = await realCapture.runPass(pool, world, pendingType3());
    assert.ok(second.stored.includes(harnessPassportUri("type3")));
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rows[0].n, 1);
  });

  describe("planted capture defects are red", () => {
    for (const defect of PLANTED_CAPTURE_DEFECTS) {
      it(`${defect.key} → ${defect.property}: ${defect.doc}`, async () => {
        await wipe();
        const plantWorld = defect.scenario.createWorld();
        plantWorld.recorded?.clearRequestLog();
        const planted = await defect.port.runPass(
          pool,
          plantWorld,
          defect.scenario.pending,
        );
        const plantLog = [...(plantWorld.recorded?.requestLog() ?? [])];
        const plantViolations = await checkProperty(defect.property, {
          pool,
          world: plantWorld,
          pending: defect.scenario.pending,
          result: planted,
          fetchLog: plantLog,
        });
        assert.ok(
          plantViolations.some((v) => v.property === defect.property),
          `${defect.key}: plant must violate ${defect.property}; got ${JSON.stringify(plantViolations)}`,
        );

        await wipe();
        const productWorld = defect.scenario.createWorld();
        productWorld.recorded?.clearRequestLog();
        const product = await realCapture.runPass(
          pool,
          productWorld,
          defect.scenario.pending,
        );
        const productLog = [...(productWorld.recorded?.requestLog() ?? [])];
        const productViolations = await checkProperty(defect.property, {
          pool,
          world: productWorld,
          pending: defect.scenario.pending,
          result: product,
          fetchLog: productLog,
        });
        assert.deepEqual(
          productViolations.filter((v) => v.property === defect.property),
          [],
          `${defect.key}: product must not violate ${defect.property}; got ${JSON.stringify(productViolations)}`,
        );
      });
    }

    it("named planted capture defects are complete vs Acceptance", () => {
      const keys = new Set(PLANTED_CAPTURE_DEFECTS.map((d) => d.key));
      for (const k of [
        "signature_type_number_check",
        "size_number_check",
        "union_gateways",
        "transport_bypassed",
        "only_first_gateway",
        "header_without_proof",
        "sig_verifies_not_id",
        "body_without_proof",
        "oversized_read_to_end",
        "outage_final",
        "unreadable_stored",
        "two_step_write",
        "uri_outside_form",
        "query_without_signature",
      ]) {
        assert.ok(keys.has(k), `missing planted defect ${k}`);
      }
      for (const d of PLANTED_CAPTURE_DEFECTS) {
        assert.ok(d.scenario != null, `${d.key} missing scenario`);
        assert.ok(
          typeof d.scenario.createWorld === "function",
          `${d.key} scenario.createWorld`,
        );
        assert.ok(Array.isArray(d.scenario.pending), `${d.key} pending`);
      }
    });
  });
});
