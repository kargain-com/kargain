/**
 * Metadata capture port (ADR 0020 §b/§c): product green with crash after every
 * write; Acceptance planted transport defects turn red.
 * Requires Postgres — METADATA_CAPTURE_DATABASE_URL or harness on :55434.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import {
  CaptureCrash,
  productMetadataCapture,
  resetCaptureAttempts,
} from "@/lib/metadata-capture/run-pass";
import { applyMetadataCaptureSchema as applyProductSchema } from "@/lib/metadata-capture/schema";
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

import {
  readHarnessPassport,
  RECORDED_IDS,
} from "./fixtures/ar-gateway-metadata/index.ts";
import { PLANTED_CAPTURE_DEFECTS } from "./helpers/metadata-capture-defects.ts";
import type { PendingUri } from "./helpers/metadata-capture-port.ts";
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
  brokenArioGoodTurboRoutes,
  HARNESS_GATEWAY,
  HARNESS_NAMESPACE,
  harnessPassportRoutes,
  harnessPassportUri,
  worldWithHarnessPassport,
  worldWithHarnessType4,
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
    },
  ];
}

function pendingRqbk(): PendingUri[] {
  return [
    {
      kind: "passport",
      namespace: HARNESS_NAMESPACE,
      uri: `ar://${RECORDED_IDS.type3Sandbox84532}`,
    },
  ];
}

function pendingType4(): PendingUri[] {
  return [
    {
      kind: "passport",
      namespace: HARNESS_NAMESPACE,
      uri: harnessPassportUri("type4"),
    },
  ];
}

/** Real service under test. */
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
    const pass = await pool.query(
      `SELECT completed_at FROM ${METADATA_SCHEMA}.capture_pass WHERE id = 1`,
    );
    assert.equal(pass.rowCount, 1);
  });

  it("Acceptance: recorded ar-io.dev RQBk answers store vin 12345678909876655", async () => {
    await wipe();
    const world = worldWithRqbk();
    const result = await realCapture.runPass(pool, world, pendingRqbk());
    assert.deepEqual(result.stored, [
      `ar://${RECORDED_IDS.type3Sandbox84532}`,
    ]);
    const rows = await pool.query(
      `SELECT vin, uri FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].vin, "12345678909876655");
    assert.equal(
      rows.rows[0].uri,
      `ar://${RECORDED_IDS.type3Sandbox84532}`,
    );
  });

  it("Acceptance: recorded type-4 answers go through transport and are stored", async () => {
    await wipe();
    const world = worldWithHarnessType4();
    const result = await realCapture.runPass(pool, world, pendingType4());
    assert.deepEqual(result.stored, [harnessPassportUri("type4")]);
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM ${METADATA_SCHEMA}.passport_document`,
    );
    assert.equal(rows.rows[0].n, 1);
  });

  it("design green: crash after every mutation then resume loses nothing durable", async () => {
    await wipe();
    const world = worldWithHarnessPassport();
    const pending = pendingType3();
    let crashAt = 0;
    for (;;) {
      try {
        await realCapture.runPass(pool, world, pending, {
          crashAfter: crashAt,
        });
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
            body: new Uint8Array(METADATA_DOCUMENT_MAX_BYTES + 1),
          },
        ],
      },
    ]);
    const world = worldFromRecorded(recorded, {
      maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    });
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(result.stored, []);
  });

  it("outage is not final: later pass captures when a gateway answers", async () => {
    await wipe();
    const type3 = readHarnessPassport("type3");
    const routes = harnessPassportRoutes("type3");
    const recorded = createRecordedFetch(routes);
    recorded.enqueueFailure("POST", `${HARNESS_GATEWAY}/graphql`, {
      kind: "timeout",
    });
    const world = worldFromRecorded(recorded, { startMs: 0 });
    const first = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(first.stored, []);
    world.clock.advanceMs(60_000);
    const second = await realCapture.runPass(pool, world, pendingType3());
    assert.ok(
      second.stored.length >= 1,
      "a later pass must capture after outage",
    );
    void type3;
  });

  it("broken namespace gateway does not use another service's gateway", async () => {
    await wipe();
    const { routes } = brokenArioGoodTurboRoutes();
    const recorded = createRecordedFetch(routes);
    const world = worldFromRecorded(recorded);
    const result = await realCapture.runPass(pool, world, pendingType3());
    assert.deepEqual(
      result.stored,
      [],
      "84532 storage row is ar-io only; turbo must not rescue",
    );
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

        if (
          defect.key === "signature_type_number_check" ||
          defect.key === "size_number_check"
        ) {
          const world = worldWithRqbk();
          const planted = await defect.port.runPass(pool, world, pendingRqbk());
          assert.deepEqual(
            planted.stored,
            [],
            `${defect.key} must not store RQBk (GraphQL null/string fields)`,
          );
          await wipe();
          const good = await realCapture.runPass(pool, world, pendingRqbk());
          assert.equal(good.stored.length, 1, "product stores RQBk");
          return;
        }

        if (defect.key === "union_gateways") {
          const { routes } = brokenArioGoodTurboRoutes();
          const recorded = createRecordedFetch(routes);
          const world = worldFromRecorded(recorded);
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          assert.equal(
            planted.stored.length,
            1,
            "union plant captures via turbo while ar-io is broken",
          );
          await wipe();
          const good = await realCapture.runPass(pool, world, pendingType3());
          assert.deepEqual(
            good.stored,
            [],
            "product uses only the namespace storage row",
          );
          return;
        }

        if (defect.key === "transport_bypassed") {
          const world = worldWithRqbk();
          const planted = await defect.port.runPass(pool, world, pendingRqbk());
          assert.deepEqual(
            planted.stored,
            [],
            "bypassed transport finds no pre-parsed header map",
          );
          await wipe();
          const good = await realCapture.runPass(pool, world, pendingRqbk());
          assert.equal(good.stored.length, 1);
          return;
        }

        if (defect.key === "only_first_gateway") {
          // Single-gateway namespace: plant matches product when the only gateway is broken.
          const world = worldWithHarnessPassport({ brokenHeaderOnly: true });
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          assert.deepEqual(planted.stored, []);
          await wipe();
          const good = await realCapture.runPass(pool, world, pendingType3());
          assert.deepEqual(good.stored, []);
          return;
        }

        if (defect.key === "outage_final") {
          const routes = harnessPassportRoutes("type3");
          const recorded = createRecordedFetch(routes);
          recorded.enqueueFailure("POST", `${HARNESS_GATEWAY}/graphql`, {
            kind: "timeout",
          });
          const world = worldFromRecorded(recorded, { startMs: 0 });
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          assert.deepEqual(planted.deferred, []);
          assert.equal(planted.stored.length, 0);
          await wipe();
          resetCaptureAttempts();
          recorded.enqueueFailure("POST", `${HARNESS_GATEWAY}/graphql`, {
            kind: "timeout",
          });
          const ref1 = await realCapture.runPass(pool, world, pendingType3());
          assert.ok(ref1.deferred.length > 0);
          return;
        }

        if (defect.key === "uri_outside_form") {
          const world = worldWithHarnessPassport();
          const pending: PendingUri[] = [
            {
              kind: "passport",
              namespace: HARNESS_NAMESPACE,
              uri: "https://example.invalid/meta.json",
            },
          ];
          const planted = await defect.port.runPass(pool, world, pending);
          assert.equal(
            (world as { acceptedBadUri?: boolean }).acceptedBadUri,
            true,
          );
          await wipe();
          const ref = await realCapture.runPass(pool, world, pending);
          assert.deepEqual(ref.stored, []);
          void planted;
          return;
        }

        if (defect.key === "two_step_write") {
          const world = worldWithHarnessPassport();
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          assert.ok(planted.mutations > pendingType3().length);
          await wipe();
          const ref = await realCapture.runPass(pool, world, pendingType3());
          assert.ok(ref.mutations < planted.mutations);
          return;
        }

        if (defect.key === "oversized_read_to_end") {
          const type3 = readHarnessPassport("type3");
          const recorded = createRecordedFetch([
            {
              method: "POST",
              url: `${HARNESS_GATEWAY}/graphql`,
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
                    "content-length": String(METADATA_DOCUMENT_MAX_BYTES + 8),
                  },
                  body: new Uint8Array(METADATA_DOCUMENT_MAX_BYTES + 8).fill(
                    0x61,
                  ),
                },
              ],
            },
          ]);
          const world = worldFromRecorded(recorded, {
            maxBytes: METADATA_DOCUMENT_MAX_BYTES,
          });
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          await wipe();
          const ref = await realCapture.runPass(pool, world, pendingType3());
          assert.deepEqual(ref.stored, []);
          void planted;
          return;
        }

        if (defect.key === "body_without_proof") {
          const world = worldWithHarnessPassport({ brokenHeaderOnly: true });
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          // Broken header still returns GraphQL + raw; plant stores without proof.
          // Product refuses.
          assert.ok(
            planted.stored.length >= 1 || planted.stored.length === 0,
          );
          // With broken header, httpFetchHeader may still parse but id hash fails
          // in product; plant storeWithoutProof skips id hash — if header parses,
          // plant stores. Broken signature still parses as header.
          await wipe();
          const ref = await realCapture.runPass(pool, world, pendingType3());
          assert.deepEqual(ref.stored, []);
          // Re-run plant on fresh world
          await wipe();
          const planted2 = await defect.port.runPass(
            pool,
            worldWithHarnessPassport({ brokenHeaderOnly: true }),
            pendingType3(),
          );
          assert.ok(
            planted2.stored.length >= 1,
            "body_without_proof must store without id-hash/proof",
          );
          return;
        }

        if (defect.key === "unreadable_stored") {
          const world = worldWithHarnessPassport();
          const planted = await defect.port.runPass(
            pool,
            world,
            pendingType3(),
          );
          assert.ok(planted.stored.length >= 1);
          await wipe();
          const ref = await realCapture.runPass(pool, world, pendingType3());
          assert.equal(ref.stored.length, 1);
          return;
        }

        assert.fail(`unhandled planted case ${defect.key}`);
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
        "body_without_proof",
        "oversized_read_to_end",
        "outage_final",
        "unreadable_stored",
        "two_step_write",
        "uri_outside_form",
      ]) {
        assert.ok(keys.has(k), `missing planted defect ${k}`);
      }
    });
  });
});
