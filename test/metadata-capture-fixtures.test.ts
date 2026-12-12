/**
 * Offline proof on recorded gateway fixtures (ADR 0020 Context 10).
 * Stand-local parse + proof; no product import; no live gateway.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GATEWAY_BASES,
  readConstructedBrokenHeader,
  readCatalog,
  readGraphql,
  readHarnessPassport,
  readHops,
  readRawBytes,
  readRqbkLegacyGraphql,
  RECORDED_IDS,
  signatureHeaderFromGraphqlTx,
} from "./fixtures/ar-gateway-metadata/index.ts";
import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./helpers/metadata-ans104-proof.ts";
import {
  LEGACY_CAPTURE_GRAPHQL_QUERY,
  STAND_CAPTURE_GRAPHQL_QUERY,
  normalizeGraphqlQuery,
} from "./helpers/metadata-capture-graphql.ts";
import { parseStandSignatureHeader } from "./helpers/metadata-capture-header-parse.ts";
import { redirectHopsAllowed } from "./helpers/metadata-capture-sim.ts";

describe("metadata capture fixtures: recorded answers", () => {
  it("catalog records commands date and three gateways", () => {
    const catalog = readCatalog();
    assert.equal(catalog.recordedAt, "2026-12-12");
    assert.deepEqual(catalog.gateways, [...GATEWAY_BASES]);
    assert.ok(catalog.items.length >= 16);
  });

  it("every GraphQL fixture carries the request it answered", () => {
    for (const base of GATEWAY_BASES) {
      for (const id of Object.values(RECORDED_IDS)) {
        let gql;
        try {
          gql = readGraphql(base, id);
        } catch {
          continue;
        }
        assert.ok(gql.request, `${base} ${id}`);
        assert.equal(typeof gql.request.query, "string");
        assert.equal(gql.request.variables.id, id);
      }
    }
    const harness = readHarnessPassport("type3");
    assert.equal(
      normalizeGraphqlQuery(harness.header.request.query),
      normalizeGraphqlQuery(STAND_CAPTURE_GRAPHQL_QUERY),
    );
  });

  it("redirect hops stay on the gateway host or its subdomains", () => {
    for (const base of GATEWAY_BASES) {
      for (const id of Object.values(RECORDED_IDS)) {
        let hops;
        try {
          hops = readHops(base, id);
        } catch {
          continue;
        }
        const allowed = redirectHopsAllowed(`${base}/raw/${id}`, hops.hops);
        assert.equal(
          allowed.ok,
          true,
          `cross-host redirect for ${base} ${id}: ${"bad" in allowed ? allowed.bad : ""}`,
        );
      }
    }
  });

  it("turbo and arweave type-3 (current query) prove offline via stand parse", async () => {
    const id = RECORDED_IDS.type3Both;
    for (const gateway of [
      "https://turbo-gateway.com",
      "https://arweave.net",
    ] as const) {
      const raw = readRawBytes(gateway, id);
      const gql = readGraphql(gateway, id);
      assert.equal(
        normalizeGraphqlQuery(gql.request.query),
        normalizeGraphqlQuery(STAND_CAPTURE_GRAPHQL_QUERY),
      );
      const tx = gql.body.data?.transaction as Record<string, unknown>;
      assert.ok(tx);
      assert.equal("signatureType" in tx, false);
      assert.equal("data" in tx, false);
      const header = parseStandSignatureHeader(tx);
      assert.ok(header, gateway);
      const proof = await proveMetadataDocument(raw, header);
      assert.equal(proof.ok, true, gateway);
      assert.equal(proof.signatureType, 3, gateway);
      assert.equal(proof.ownerLen, 65, gateway);
      assert.equal(proof.dataLen, 1271, gateway);
    }
  });

  it("turbo and arweave type-4 (current query) prove offline via stand parse", async () => {
    const id = RECORDED_IDS.type4Turbo;
    for (const gateway of [
      "https://turbo-gateway.com",
      "https://arweave.net",
    ] as const) {
      const raw = readRawBytes(gateway, id);
      const gql = readGraphql(gateway, id);
      assert.equal(
        normalizeGraphqlQuery(gql.request.query),
        normalizeGraphqlQuery(STAND_CAPTURE_GRAPHQL_QUERY),
      );
      const tx = gql.body.data?.transaction;
      assert.ok(tx);
      const header = parseStandSignatureHeader(tx);
      assert.ok(header, gateway);
      const proof = await proveMetadataDocument(raw, header);
      assert.equal(proof.ok, true, gateway);
      assert.equal(proof.signatureType, 4, gateway);
      assert.equal(proof.ownerLen, 32, gateway);
    }
  });

  it("ar-io.dev RQBk current-query fixture proves and has no unasked fields", async () => {
    const id = RECORDED_IDS.type3Sandbox84532;
    const raw = readRawBytes("https://ar-io.dev", id);
    const gql = readGraphql("https://ar-io.dev", id);
    assert.equal(
      normalizeGraphqlQuery(gql.request.query),
      normalizeGraphqlQuery(STAND_CAPTURE_GRAPHQL_QUERY),
    );
    const tx = gql.body.data?.transaction as Record<string, unknown>;
    assert.ok(tx);
    assert.equal("signatureType" in tx, false);
    assert.equal("data" in tx, false);
    const header = parseStandSignatureHeader(tx);
    assert.ok(header);
    const proof = await proveMetadataDocument(raw, header);
    assert.equal(proof.ok, true);
    assert.equal(proof.signatureType, 3);
    assert.equal(JSON.parse(raw.toString("utf8")).vin, "12345678909876655");
  });

  it("RQBk legacy fixture keeps signatureType null and string size for the old request", async () => {
    const legacy = readRqbkLegacyGraphql();
    assert.equal(
      normalizeGraphqlQuery(legacy.request.query),
      normalizeGraphqlQuery(LEGACY_CAPTURE_GRAPHQL_QUERY),
    );
    const tx = legacy.body.data?.transaction as Record<string, unknown>;
    assert.ok(tx);
    assert.equal(tx.signatureType, null);
    assert.equal(typeof (tx.data as { size?: unknown }).size, "string");
    const header = parseStandSignatureHeader(tx);
    assert.ok(header, "stand parser must accept null signatureType");
    const raw = readRawBytes(
      "https://ar-io.dev",
      RECORDED_IDS.type3Sandbox84532,
    );
    const proof = await proveMetadataDocument(raw, header);
    assert.equal(proof.ok, true);
  });

  it("broken ar-io header: sha256(signature) is not the id (expected red idOk)", async () => {
    const broken = readConstructedBrokenHeader();
    const tx = broken.body.data?.transaction as Record<string, unknown>;
    assert.ok(tx);
    const header = signatureHeaderFromGraphqlTx(tx);
    assert.ok(header);
    assert.equal(signatureIdMatches(header.signature, header.id), false);
    const raw = readRawBytes("https://turbo-gateway.com", RECORDED_IDS.type3Both);
    const proof = await proveMetadataDocument(raw, header);
    assert.equal(proof.idOk, false);
    assert.equal(proof.ok, false);
  });

  it("harness-minted passport type-3 and type-4 prove offline", async () => {
    for (const kind of ["type3", "type4"] as const) {
      const { payload, header } = readHarnessPassport(kind);
      const tx = header.body.data?.transaction;
      assert.ok(tx);
      const parsed = parseStandSignatureHeader(tx);
      assert.ok(parsed);
      const proof = await proveMetadataDocument(payload, parsed);
      assert.equal(proof.ok, true, kind);
    }
  });

  it("nonexistent id has no GraphQL transaction on turbo", () => {
    const gql = readGraphql("https://turbo-gateway.com", RECORDED_IDS.nonexistent);
    assert.equal(gql.body.data?.transaction ?? null, null);
  });
});
