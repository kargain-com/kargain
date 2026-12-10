/**
 * Process-level replay check (ADR 0020 P1 / #117 Task 4).
 *
 * Same local chain + stored documents, indexed by Ponder under two identities;
 * the second with the network blocked at the process boundary (fixture gateway
 * stopped — no `globalThis.fetch` patch).
 *
 * CI asserts residual divergence (live ≠ blocked) so the gate stays green on
 * today's handlers. Evidence runs equality (red today). #101 flips residual →
 * equality without rewriting collection.
 *
 * Planted `handler_reads_stored_document`: scratch-patched owners read
 * `kargain_metadata.*_document`; store-present ≠ store-absent with network
 * blocked turns the equality check red.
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
    // hardhat connection has no required dispose; leave node to harness trap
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

  it("residual: live fetch ≠ network-blocked replay (P1 on today's handlers)", async () => {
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

      // Process-boundary block: stop fixture gateway; keep ARWEAVE_GATEWAY URL.
      const gatewayPid =
        process.env.KARGAIN_METADATA_REPLAY_GATEWAY_PID ??
        readFileSync(join(env.workdir, "gateway.pid"), "utf8").trim();
      try {
        process.kill(Number(gatewayPid), "SIGTERM");
      } catch {
        // already gone
      }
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
          expectFields: false,
        });

        const equal = answersEqual(live, blocked);
        console.log(
          `residual replay P1: live make=${live.passport.make} slug=${live.verifier.slug}; ` +
            `blocked make=${blocked.passport.make} slug=${blocked.verifier.slug}; ` +
            `fp live=${answersFingerprint(live)} blocked=${answersFingerprint(blocked)}`,
        );
        writeFileSync(
          join(env.workdir, "residual-answers.json"),
          JSON.stringify({ live, blocked }, null, 2),
        );

        // CI: residual divergence (green today). Evidence: equality (red today).
        if (process.env.KARGAIN_METADATA_REPLAY_ASSERT === "equality") {
          assert.equal(
            equal,
            true,
            `equality red on today's handlers:\nlive=${JSON.stringify(live)}\nblocked=${JSON.stringify(blocked)}`,
          );
        } else {
          assert.equal(
            equal,
            false,
            "residual P1: today's handlers must diverge when the network is blocked",
          );
        }
      } finally {
        await ponderB.stop();
      }
    } finally {
      await ponderA.stop();
    }
  });

  it("planted handler_reads_stored_document: store-present ≠ store-absent (network blocked)", async () => {
    await mintOnce();

    const overlayOut = execFileSync(
      "node",
      ["--import", "tsx", "scripts/lib/metadata-replay-plant-overlay.ts"],
      { cwd: env.root, encoding: "utf8" },
    );
    const overlayLine = overlayOut
      .split("\n")
      .find((l) => l.startsWith("OVERLAY_DIR="));
    assert.ok(overlayLine, "overlay script must print OVERLAY_DIR=");
    const overlayDir = overlayLine.slice("OVERLAY_DIR=".length).trim();

    const pool = new pg.Pool({ connectionString: env.databaseUrl });
    try {
      await applyMetadataCaptureSchema(pool);
      const passportBytes = readFileSync(join(env.workdir, "passport.json"));
      const karProBytes = readFileSync(join(env.workdir, "kar-pro.json"));

      await pool.query(
        `INSERT INTO kargain_metadata.passport_document
          (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
         VALUES ($1,$2,$3,'sig','owner','','', '[]'::jsonb, $4, $5, $6, $7)
         ON CONFLICT (namespace, uri) DO UPDATE SET
           bytes = EXCLUDED.bytes, vin = EXCLUDED.vin, make = EXCLUDED.make,
           model = EXCLUDED.model, year = EXCLUDED.year`,
        [
          31337,
          env.ids.passportUri,
          passportBytes,
          env.ids.vin,
          env.ids.make,
          "Civic",
          2018,
        ],
      );
      await pool.query(
        `INSERT INTO kargain_metadata.kar_pro_document
          (namespace, uri, bytes, signature, owner, target, anchor, tags, slug)
         VALUES ($1,$2,$3,'sig','owner','','','[]'::jsonb,$4)
         ON CONFLICT (namespace, uri) DO UPDATE SET bytes = EXCLUDED.bytes, slug = EXCLUDED.slug`,
        [31337, env.ids.karProUri, karProBytes, env.ids.slug],
      );

      const schemaWith = randomWriterSchema();
      const schemaWithout = randomWriterSchema();
      const logWith = join(env.workdir, `ponder-plant-with-${schemaWith}.log`);
      const logWithout = join(
        env.workdir,
        `ponder-plant-without-${schemaWithout}.log`,
      );

      // Gateway already stopped after residual; keep the same unreachable URL.
      const withStore = await startPonder({
        root: env.root,
        cwd: overlayDir,
        schema: schemaWith,
        databaseUrl: env.databaseUrl,
        arweaveGateway: env.gatewayBase,
        logPath: logWith,
        workdir: env.workdir,
        port: env.ponderPort,
      });
      let present: ReplayAnswers;
      try {
        await waitReady(env.ponderUrl);
        present = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: true,
        });
        assert.equal(present.passport.make, env.ids.make);
        assert.equal(present.verifier.slug, env.ids.slug);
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
        logPath: logWithout,
        workdir: env.workdir,
        port: env.ponderPort,
      });
      try {
        await waitReady(env.ponderUrl);
        const absent = await snapshotAnswers({
          ponderUrl: env.ponderUrl,
          tokenId,
          verifierAddress,
          expectFields: false,
        });
        const equal = answersEqual(present, absent);
        assert.equal(
          equal,
          false,
          "planted handler_reads_stored_document must diverge when the store is empty",
        );
        console.log(
          `planted handler_reads_stored_document: present make=${present.passport.make} slug=${present.verifier.slug}; ` +
            `absent make=${absent.passport.make} slug=${absent.verifier.slug}`,
        );
        writeFileSync(
          join(env.workdir, "plant-handler-reads-stored-document.json"),
          JSON.stringify({ present, absent }, null, 2),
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
