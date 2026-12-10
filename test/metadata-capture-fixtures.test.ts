/**
 * Offline proof on recorded gateway fixtures (ADR 0020 Context 10).
 * No test reaches a live gateway.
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
  RECORDED_IDS,
} from "./fixtures/ar-gateway-metadata/index.ts";
import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./helpers/metadata-ans104-proof.ts";
import { redirectHopsAllowed } from "./helpers/metadata-capture-sim.ts";

describe("metadata capture fixtures: recorded answers", () => {
  it("catalog records commands date and three gateways", () => {
    const catalog = readCatalog();
    assert.equal(catalog.recordedAt, "2026-12-10");
    assert.deepEqual(catalog.gateways, [...GATEWAY_BASES]);
    assert.ok(catalog.items.length >= 15);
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

  it("turbo type-3 proves offline (expected green)", async () => {
    const id = RECORDED_IDS.type3Both;
    const raw = readRawBytes("https://turbo-gateway.com", id);
    const gql = readGraphql("https://turbo-gateway.com", id);
    const tx = gql.body.data?.transaction;
    assert.ok(tx);
    const proof = await proveMetadataDocument(raw, tx);
    assert.equal(proof.idOk, true);
    assert.equal(proof.sigOk, true);
    assert.equal(proof.ok, true);
    assert.equal(proof.signatureType, 3);
    assert.equal(proof.ownerLen, 65);
    assert.equal(proof.dataLen, 1271);
  });

  it("turbo type-4 proves offline (expected green)", async () => {
    const id = RECORDED_IDS.type4Turbo;
    const raw = readRawBytes("https://turbo-gateway.com", id);
    const gql = readGraphql("https://turbo-gateway.com", id);
    const tx = gql.body.data?.transaction;
    assert.ok(tx);
    const proof = await proveMetadataDocument(raw, tx);
    assert.equal(proof.ok, true);
    assert.equal(proof.signatureType, 4);
    assert.equal(proof.ownerLen, 32);
  });

  it("broken ar-io header: sha256(signature) is not the id (expected red idOk)", async () => {
    const broken = readConstructedBrokenHeader();
    const tx = broken.body.data?.transaction;
    assert.ok(tx);
    assert.equal(signatureIdMatches(tx.signature, tx.id), false);
    const raw = readRawBytes("https://turbo-gateway.com", RECORDED_IDS.type3Both);
    const proof = await proveMetadataDocument(raw, tx);
    assert.equal(proof.idOk, false);
    assert.equal(proof.ok, false);
  });

  it("harness-minted passport type-3 and type-4 prove offline", async () => {
    for (const kind of ["type3", "type4"] as const) {
      const { payload, header } = readHarnessPassport(kind);
      const tx = header.body.data?.transaction;
      assert.ok(tx);
      const proof = await proveMetadataDocument(payload, tx);
      assert.equal(proof.ok, true, kind);
    }
  });

  it("nonexistent id has no GraphQL transaction on turbo", () => {
    const gql = readGraphql("https://turbo-gateway.com", RECORDED_IDS.nonexistent);
    assert.equal(gql.body.data?.transaction ?? null, null);
  });
});
