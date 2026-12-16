/**
 * Process-level replay check (ADR 0020 P1 / #101 switch).
 *
 * P1: same chain + store, indexed under two identities — A with the fixture
 * gateway serving documents, B with the network blocked at the process
 * boundary. Answers are equal (join-at-read). Planted handler fetch makes P1 red.
 *
 * Join at read: whole writer-schema passport/verifier rows (catalog columns)
 * are identical whether the store was present or absent at index time; on one
 * running identity the API answers change when the store changes, without a
 * reindex. Planted handler_reads_stored_document makes that same
 * indexRowsEqual check red with both rows present.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import hardhat from "hardhat";
import pg from "pg";

import { Category, joinVerifier } from "../scripts/lib/local-stack.js";
import { requireLocalDeployment } from "../scripts/lib/load-deployment.js";
import { applyMetadataCaptureSchema } from "./helpers/metadata-capture-schema.ts";
import {
  answersEqual,
  answersFingerprint,
  pollJson,
  randomWriterSchema,
  requireReplayEnv,
  startPonder,
  waitReady,
  type ReplayAnswers,
} from "./helpers/metadata-replay-harness.ts";

const run = process.env.KARGAIN_METADATA_REPLAY === "1" ? describe : describe.skip;

type NetworkConnection = Awaited<ReturnType<typeof hardhat.network.connect>>;

function asWallet(
  w: Awaited<
    ReturnType<
      Awaited<ReturnType<typeof hardhat.network.connect>>["viem"]["getWalletClients"]
    >
  >[number],
) {
  assert.ok(w);
  return w;
}

async function snapshotAnswers(args: {
  ponderUrl: string;
  tokenId: string;
  verifierAddress: string;
  expectFields: boolean;
}): Promise<ReplayAnswers> {
  const passport = await pollJson(
    `${args.ponderUrl}/passports/${args.tokenId}`,
    (body) => {
      if (typeof body.id !== "string") return false;
      if (!args.expectFields) return true;
      return typeof body.make === "string" && body.make.length > 0;
    },
  );
  const verifier = await pollJson(
    `${args.ponderUrl}/verifiers/${args.verifierAddress}`,
    (body) => {
      if (typeof body.address !== "string") return false;
      const identity = body.identity as Record<string, unknown> | undefined;
      if (identity == null || typeof identity !== "object") return false;
      if (!args.expectFields) return true;
      return typeof identity.slug === "string" && identity.slug.length > 0;
    },
  );
  const identity = verifier.identity as Record<string, unknown>;
  return {
    passport: {
      id: String(passport.id),
      make: String(passport.make ?? ""),
      vin: String(passport.vin ?? ""),
      model: String(passport.model ?? ""),
      tokenUri: String(passport.tokenUri ?? ""),
    },
    verifier: {
      address: String(verifier.address),
      slug: String(identity.slug ?? ""),
      locationLabel: String(identity.locationLabel ?? ""),
      metadataURI: String(identity.metadataURI ?? ""),
    },
  };
}

/** Catalog columns for a writer-schema table (every physical column, ordered). */
async function catalogColumns(
  pool: pg.Pool,
  schema: string,
  table: string,
): Promise<string[]> {
  const r = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schema, table],
  );
  assert.ok(
    r.rows.length > 0,
    `writer table ${schema}.${table} must exist in the catalog`,
  );
  return r.rows.map((row) => row.column_name);
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Whole-row fingerprint of writer-schema passport + verifier. Columns come
 * from the catalog (not a hand list), so a plant that adds store-derived
 * columns is visible to the same check the product uses. Waits until both
 * rows are present.
 */
async function snapshotIndexRows(
  pool: pg.Pool,
  schema: string,
  tokenId: string,
  verifierAddress: string,
): Promise<{ passport: Record<string, unknown>; verifier: Record<string, unknown> }> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const ready = await pool.query(
      `SELECT
         EXISTS(SELECT 1 FROM ${quoteIdent(schema)}.passport WHERE id = $1) AS passport_ready,
         EXISTS(
           SELECT 1 FROM ${quoteIdent(schema)}.verifier
           WHERE lower(address) = lower($2)
         ) AS verifier_ready`,
      [tokenId, verifierAddress],
    );
    const row = ready.rows[0] as
      | { passport_ready: boolean; verifier_ready: boolean }
      | undefined;
    if (row?.passport_ready === true && row?.verifier_ready === true) {
      const passportCols = await catalogColumns(pool, schema, "passport");
      const verifierCols = await catalogColumns(pool, schema, "verifier");
      const passport = await pool.query(
        `SELECT ${passportCols.map(quoteIdent).join(", ")}
         FROM ${quoteIdent(schema)}.passport WHERE id = $1`,
        [tokenId],
      );
      const verifier = await pool.query(
        `SELECT ${verifierCols.map(quoteIdent).join(", ")}
         FROM ${quoteIdent(schema)}.verifier
         WHERE lower(address) = lower($1)`,
        [verifierAddress],
      );
      assert.ok(passport.rows[0] != null, "passport row vanished after ready");
      assert.ok(verifier.rows[0] != null, "verifier row vanished after ready");
      return {
        passport: passport.rows[0] as Record<string, unknown>,
        verifier: verifier.rows[0] as Record<string, unknown>,
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `index rows for passport ${tokenId} / verifier ${verifierAddress} not ready in ${schema}`,
  );
}

function indexRowsEqual(
  a: { passport: Record<string, unknown>; verifier: Record<string, unknown> },
  b: { passport: Record<string, unknown>; verifier: Record<string, unknown> },
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function seedDocuments(
  pool: pg.Pool,
  env: ReturnType<typeof requireReplayEnv>,
): Promise<void> {
  await applyMetadataCaptureSchema(pool);
  const passportBytes = readFileSync(join(env.workdir, "passport.json"));
  const karProBytes = readFileSync(join(env.workdir, "kar-pro.json"));
  const karProFields = JSON.parse(karProBytes.toString("utf8")) as unknown;

  await pool.query(
    `INSERT INTO kargain_metadata.passport_document
      (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year, fields)
     VALUES ($1,$2,$3,'sig','owner','','', '[]'::jsonb, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (namespace, uri) DO UPDATE SET
       bytes = EXCLUDED.bytes, vin = EXCLUDED.vin, make = EXCLUDED.make,
       model = EXCLUDED.model, year = EXCLUDED.year, fields = EXCLUDED.fields`,
    [
      31337,
      env.ids.passportUri,
      passportBytes,
      env.ids.vin,
      env.ids.make,
      "Civic",
      2018,
      JSON.stringify({
        vin: env.ids.vin,
        make: env.ids.make,
        model: "Civic",
        year: 2018,
      }),
    ],
  );
  await pool.query(
    `INSERT INTO kargain_metadata.kar_pro_document
      (namespace, uri, bytes, signature, owner, target, anchor, tags, slug, fields)
     VALUES ($1,$2,$3,'sig','owner','','','[]'::jsonb,$4,$5::jsonb)
     ON CONFLICT (namespace, uri) DO UPDATE SET
       bytes = EXCLUDED.bytes, slug = EXCLUDED.slug, fields = EXCLUDED.fields`,
    [31337, env.ids.karProUri, karProBytes, env.ids.slug, JSON.stringify(karProFields)],
  );
}

function stopFixtureGateway(env: ReturnType<typeof requireReplayEnv>): void {
  const gatewayPid =
    process.env.KARGAIN_METADATA_REPLAY_GATEWAY_PID ??
    readFileSync(join(env.workdir, "gateway.pid"), "utf8").trim();
  try {
    process.kill(Number(gatewayPid), "SIGTERM");
  } catch {
    // already gone
  }
}

function buildOverlay(plant: "fetch" | "store_read", root: string): string {
  const overlayOut = execFileSync(
    "node",
    ["--import", "tsx", "scripts/lib/metadata-replay-plant-overlay.ts", `--plant=${plant}`],
    { cwd: root, encoding: "utf8" },
  );
  const overlayLine = overlayOut
    .split("\n")
    .find((l) => l.startsWith("OVERLAY_DIR="));
  assert.ok(overlayLine, "overlay script must print OVERLAY_DIR=");
  return overlayLine.slice("OVERLAY_DIR=".length).trim();
}

run("metadata capture replay (Hardhat + Postgres + Ponder)", () => {
  const env = requireReplayEnv();
  let connection: NetworkConnection | undefined;
  let tokenId = "";
  let verifierAddress = "";
  let minted = false;

  before(async () => {
    requireLocalDeployment();
    connection = await hardhat.network.connect({ network: "localhost" });
  });

  after(async () => {
    void connection;
  });

  async function mintOnce(): Promise<void> {
    if (minted) return;
    assert.ok(connection);
    const { viem } = connection;
    const deployment = requireLocalDeployment();
    const passport = await viem.getContractAt("KarPassport", deployment.karPassport);
    const staking = await viem.getContractAt("KarProStaking", deployment.karProStaking);
    const wallets = await viem.getWalletClients();
    const owner = asWallet(wallets[1]!);
    const verifier = asWallet(wallets[2]!);
    verifierAddress = verifier.account.address;

    await joinVerifier(staking, verifier, {
      category: Category.INSPECTOR,
      name: "Replay Verifier",
      metadataURI: env.ids.karProUri,
    });
    const next = (await passport.read.nextTokenId()) as bigint;
    await passport.write.mintPassport([owner.account.address, env.ids.passportUri], {
      account: owner.account,
    });
    tokenId = String(next);
    minted = true;
  }

  it("P1 equality: gateway-up identity == network-blocked identity (store present)", async () => {
    assert.equal(
      process.env.KARGAIN_METADATA_REPLAY_ASSERT,
      "equality",
      "harness must export KARGAIN_METADATA_REPLAY_ASSERT=equality",
    );

    const pool = new pg.Pool({ connectionString: env.databaseUrl });
    try {
      await seedDocuments(pool, env);
    } finally {
      await pool.end();
    }

    const schemaA = randomWriterSchema();
    const schemaB = randomWriterSchema();
    const logA = join(env.workdir, `ponder-a-${schemaA}.log`);
    const logB = join(env.workdir, `ponder-b-${schemaB}.log`);

    const ponderA = await startPonder({
      root: env.root,
      schema: schemaA,
      databaseUrl: env.databaseUrl,
      arweaveGateway: env.gatewayBase,
      logPath: logA,
      workdir: env.workdir,
      port: env.ponderPort,
    });
    try {
      await waitReady(env.ponderUrl);
      await mintOnce();
      const live = await snapshotAnswers({
        ponderUrl: env.ponderUrl,
        tokenId,
        verifierAddress,
        expectFields: true,
      });
      assert.equal(live.passport.make, env.ids.make, "live passport make");
      assert.equal(live.passport.vin, env.ids.vin, "live passport vin");
      assert.equal(live.verifier.slug, env.ids.slug, "live verifier slug");

      await ponderA.stop();

      // Process-boundary block: stop fixture gateway; keep fixture gateway URL.
      stopFixtureGateway(env);
      await new Promise((r) => setTimeout(r, 500));

      const ponderB = await startPonder({
        root: env.root,
        schema: schemaB,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: logB,
        workdir: env.workdir,
        port: env.ponderPort,
      });
      try {
        await waitReady(env.ponderUrl);
        const blocked = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: true,
        });

        const equal = answersEqual(live, blocked);
        console.log(
          `equality replay P1: live make=${live.passport.make} slug=${live.verifier.slug}; ` +
            `blocked make=${blocked.passport.make} slug=${blocked.verifier.slug}; ` +
            `fp live=${answersFingerprint(live)} blocked=${answersFingerprint(blocked)}`,
        );
        writeFileSync(
          join(env.workdir, "equality-answers.json"),
          JSON.stringify({ live, blocked }, null, 2),
        );

        assert.equal(
          equal,
          true,
          `P1 equality required:\nlive=${JSON.stringify(live)}\nblocked=${JSON.stringify(blocked)}`,
        );
      } finally {
        await ponderB.stop();
      }
    } finally {
      await ponderA.stop();
    }
  });

  it("planted fetch_inside_handler makes P1 red", async () => {
    await mintOnce();
    // Gateway was stopped by P1; restart it for the live half of this plant.
    const mapPath = join(env.workdir, "gateway-map.json");
    assert.ok(
      readFileSync(mapPath, "utf8").length > 0,
      "gateway map must exist from harness",
    );
    const { spawn } = await import("node:child_process");
    const { createWriteStream } = await import("node:fs");
    const gwLog = join(env.workdir, "plant-fetch-gateway.log");
    const gw = spawn(
      "node",
      [
        "--import",
        "tsx",
        "scripts/lib/metadata-replay-fixture-gateway.ts",
        "--port",
        "0",
        "--map",
        mapPath,
      ],
      {
        cwd: env.root,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const gwOut = createWriteStream(gwLog, { flags: "w" });
    gw.stdout?.pipe(gwOut);
    gw.stderr?.pipe(gwOut);
    let gwPort = "";
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("plant fetch gateway did not bind")),
          10_000,
        );
        const onData = (buf: Buffer) => {
          const m = /GATEWAY_PORT=(\d+)/.exec(buf.toString("utf8"));
          if (m) {
            gwPort = m[1]!;
            clearTimeout(timer);
            resolve();
          }
        };
        gw.stdout?.on("data", onData);
        gw.stderr?.on("data", onData);
      });
    } catch (err) {
      if (gw.pid) {
        try {
          process.kill(-gw.pid, "SIGTERM");
        } catch {
          /* */
        }
      }
      throw err;
    }
    const gatewayBase = `http://127.0.0.1:${gwPort}`;

    const overlayDir = buildOverlay("fetch", env.root);
    const pool = new pg.Pool({ connectionString: env.databaseUrl });
    try {
      await seedDocuments(pool, env);

      const schemaA = randomWriterSchema();
      const schemaB = randomWriterSchema();
      const withGw = await startPonder({
        root: env.root,
        cwd: overlayDir,
        schema: schemaA,
        databaseUrl: env.databaseUrl,
        arweaveGateway: gatewayBase,
        logPath: join(env.workdir, `ponder-plant-fetch-a-${schemaA}.log`),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      let live: ReplayAnswers;
      try {
        await waitReady(env.ponderUrl);
        live = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: true,
        });
      } finally {
        await withGw.stop();
      }

      if (gw.pid) {
        try {
          process.kill(-gw.pid, "SIGTERM");
        } catch {
          try {
            gw.kill("SIGTERM");
          } catch {
            /* */
          }
        }
      }
      await new Promise((r) => setTimeout(r, 500));

      const blockedGw = await startPonder({
        root: env.root,
        cwd: overlayDir,
        schema: schemaB,
        databaseUrl: env.databaseUrl,
        arweaveGateway: gatewayBase,
        logPath: join(env.workdir, `ponder-plant-fetch-b-${schemaB}.log`),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      try {
        await waitReady(env.ponderUrl);
        const blocked = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: false,
        });
        const equal = answersEqual(live, blocked);
        assert.equal(
          equal,
          false,
          "planted fetch_inside_handler must make P1 red",
        );
        console.log(
          `planted fetch_inside_handler: live make=${live.passport.make}; ` +
            `blocked make=${blocked.passport.make}`,
        );
      } finally {
        await blockedGw.stop();
      }
    } finally {
      await pool.end();
      execFileSync("rm", ["-rf", overlayDir], { stdio: "ignore" });
      if (gw.pid) {
        try {
          process.kill(-gw.pid, "SIGTERM");
        } catch {
          /* */
        }
      }
    }
  });

  it("join at read: index rows identical with/without store; API follows store without reindex", async () => {
    await mintOnce();

    const pool = new pg.Pool({ connectionString: env.databaseUrl });
    try {
      await seedDocuments(pool, env);

      const schemaWith = randomWriterSchema();
      const schemaWithout = randomWriterSchema();

      const withStore = await startPonder({
        root: env.root,
        schema: schemaWith,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: join(env.workdir, `ponder-join-with-${schemaWith}.log`),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      let presentAnswers: ReplayAnswers;
      let presentIndex: Awaited<ReturnType<typeof snapshotIndexRows>>;
      try {
        await waitReady(env.ponderUrl);
        presentAnswers = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: true,
        });
        presentIndex = await snapshotIndexRows(
          pool,
          schemaWith,
          tokenId,
          verifierAddress,
        );
        assert.equal(presentAnswers.passport.make, env.ids.make);
      } finally {
        await withStore.stop();
      }

      await pool.query(`TRUNCATE kargain_metadata.passport_document`);
      await pool.query(`TRUNCATE kargain_metadata.kar_pro_document`);

      const withoutStore = await startPonder({
        root: env.root,
        schema: schemaWithout,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: join(env.workdir, `ponder-join-without-${schemaWithout}.log`),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      try {
        await waitReady(env.ponderUrl);
        const absentIndex = await snapshotIndexRows(
          pool,
          schemaWithout,
          tokenId,
          verifierAddress,
        );
        assert.equal(
          indexRowsEqual(presentIndex, absentIndex),
          true,
          "writer-schema rows must be identical whether the store was present at index",
        );

        // Same running identity: API answers follow the store without a reindex.
        const absentAnswers = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: false,
        });
        assert.equal(
          answersEqual(presentAnswers, absentAnswers),
          false,
          "API must diverge when the store is empty",
        );

        await seedDocuments(pool, env);
        const restored = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: true,
        });
        assert.equal(
          answersEqual(presentAnswers, restored),
          true,
          "API must restore fields when the store is re-seeded without a reindex",
        );
        console.log(
          `join_at_read: indexEqual=true; api absent make=${absentAnswers.passport.make}; ` +
            `restored make=${restored.passport.make}`,
        );
      } finally {
        await withoutStore.stop();
      }
    } finally {
      await pool.end();
    }
  });

  it("planted handler_reads_stored_document makes index-equality red", async () => {
    await mintOnce();
    const overlayDir = buildOverlay("store_read", env.root);
    const pool = new pg.Pool({ connectionString: env.databaseUrl });
    try {
      await seedDocuments(pool, env);

      const schemaWith = randomWriterSchema();
      const schemaWithout = randomWriterSchema();

      const withStore = await startPonder({
        root: env.root,
        cwd: overlayDir,
        schema: schemaWith,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: join(env.workdir, `ponder-plant-store-with-${schemaWith}.log`),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      let presentIndex: Awaited<ReturnType<typeof snapshotIndexRows>>;
      try {
        await waitReady(env.ponderUrl);
        presentIndex = await snapshotIndexRows(
          pool,
          schemaWith,
          tokenId,
          verifierAddress,
        );
      } finally {
        await withStore.stop();
      }

      await pool.query(`TRUNCATE kargain_metadata.passport_document`);
      await pool.query(`TRUNCATE kargain_metadata.kar_pro_document`);

      const withoutStore = await startPonder({
        root: env.root,
        cwd: overlayDir,
        schema: schemaWithout,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: join(
          env.workdir,
          `ponder-plant-store-without-${schemaWithout}.log`,
        ),
        workdir: env.workdir,
        port: env.ponderPort,
      });
      try {
        await waitReady(env.ponderUrl);
        const absentIndex = await snapshotIndexRows(
          pool,
          schemaWithout,
          tokenId,
          verifierAddress,
        );
        assert.equal(
          indexRowsEqual(presentIndex, absentIndex),
          false,
          "planted handler_reads_stored_document must make indexRowsEqual red with both rows present",
        );
        console.log(
          `planted handler_reads_stored_document: indexRowsEqual=false; ` +
            `present make=${String(presentIndex.passport.make ?? "")}; ` +
            `absent make=${String(absentIndex.passport.make ?? "")}`,
        );
      } finally {
        await withoutStore.stop();
      }
    } finally {
      await pool.end();
      execFileSync("rm", ["-rf", overlayDir], { stdio: "ignore" });
    }
  });
});
