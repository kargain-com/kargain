/**
 * Live fold upserts only payload-touched passports + duplicateVin companions.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  emptyEntityProjectionReplayState,
  finalizeTouchedEntityProjectionState,
  type PassportEntityProjectionDraft,
} from "../lib/svm/passport-entity-projection.js";
import {
  emptyInlineProjectionState,
  projectPayloadsIntoWriter,
} from "../svm-ingest/projection-projector.js";
import {
  buildPassportMintedBody,
  buildPassportUriUpdatedBody,
  globalTokenId,
  PASSPORT_MINTED_DISC,
  PASSPORT_URI_UPDATED_DISC,
} from "./fixtures/svm-ingest/borsh-fixtures.js";
import { FIXTURE_NAMESPACE } from "./fixtures/svm-ingest/fixture-block.js";
import { createMemorySvmProjectionWriter } from "./svm-projection-memory-writer.js";

function draftEntity(
  localSeq: number,
  vin: string,
): PassportEntityProjectionDraft {
  const id = globalTokenId(FIXTURE_NAMESPACE, localSeq).toString();
  const ts = 1n;
  return {
    id,
    chainId: FIXTURE_NAMESPACE,
    entityOrigin: "minted",
    owner: "owner",
    status: "UNVERIFIED",
    verifier: "",
    verifiedAt: 0n,
    tokenUri: `ar://seed-${localSeq}`,
    coverPhotoUri: "",
    vin,
    make: "Make",
    model: "Model",
    year: 2024,
    mileageKm: 1,
    lastDisputer: "",
    disputeReason: "",
    disputeWithdrawnAt: 0n,
    lastVerificationResetAt: 0n,
    duplicateVin: false,
    lastMetadataChangeAt: 0n,
    verificationResetCount: 0,
    hadDispute: false,
    lastDisputeResolvedAt: 0n,
    lastDisputeTerminal: "",
    disputeOpenedAt: 0n,
    fuelType: "",
    bodyType: "",
    transmission: "",
    condition: "",
    vehicleType: "",
    colour: "",
    locationLabel: "",
    locationPlaceId: "",
    locationCountryCode: "",
    disputeDeposit: null,
    createdAt: ts,
    updatedAt: ts,
  };
}

describe("svm projection touched upsert", () => {
  it("VIN becoming duplicate upserts only the companions", () => {
    const state = emptyEntityProjectionReplayState();
    const a = draftEntity(1, "VIN-A");
    const b = draftEntity(2, "VIN-B");
    const c = draftEntity(3, "VIN-C");
    state.entities.set(a.id, a);
    state.entities.set(b.id, b);
    state.entities.set(c.id, c);

    a.vin = "VIN-B";
    const out = finalizeTouchedEntityProjectionState(
      state,
      new Set([a.id]),
    );
    const ids = out.map((r) => r.id).sort();
    assert.deepEqual(ids, [a.id, b.id].sort());
    assert.equal(state.entities.get(a.id)?.duplicateVin, true);
    assert.equal(state.entities.get(b.id)?.duplicateVin, true);
    assert.equal(state.entities.get(c.id)?.duplicateVin, false);
  });

  it("VIN leaving a shared value clears the companion", () => {
    const state = emptyEntityProjectionReplayState();
    const a = draftEntity(1, "SHARED");
    const b = draftEntity(2, "SHARED");
    const c = draftEntity(3, "OTHER");
    a.duplicateVin = true;
    b.duplicateVin = true;
    state.entities.set(a.id, a);
    state.entities.set(b.id, b);
    state.entities.set(c.id, c);

    a.vin = "UNIQUE";
    const out = finalizeTouchedEntityProjectionState(
      state,
      new Set([a.id]),
    );
    const ids = out.map((r) => r.id).sort();
    assert.deepEqual(ids, [a.id, b.id].sort());
    assert.equal(state.entities.get(a.id)?.duplicateVin, false);
    assert.equal(state.entities.get(b.id)?.duplicateVin, false);
    assert.equal(state.entities.get(c.id)?.duplicateVin, false);
  });

  it("after seeding many passports one URI update upserts only the touched row", async () => {
    const N = 1_000;
    const state = emptyInlineProjectionState();
    for (let i = 0; i < N; i++) {
      const row = draftEntity(i, `VIN-${i}`);
      state.entity.entities.set(row.id, row);
    }
    // Watermark before the new event so older synthetic ids are skipped.
    state.lastFoldedPayloadId = `${FIXTURE_NAMESPACE}:1:0:0`;

    const tokenId = globalTokenId(FIXTURE_NAMESPACE, 0);
    const disc = Buffer.from(PASSPORT_URI_UPDATED_DISC, "hex");
    const body = buildPassportUriUpdatedBody({
      tokenId,
      newUri: "ar://touched-only",
    });
    const payload = {
      id: `${FIXTURE_NAMESPACE}:2:0:0`,
      namespace: FIXTURE_NAMESPACE,
      slot: 2,
      txIndexInBlock: 0,
      logIndex: 0,
      txSignature: "sig",
      emittingProgram: "11111111111111111111111111111112",
      discriminator: disc,
      eventName: "PassportURIUpdated",
      contractName: "KarPassport",
      payloadBytes: Buffer.concat([disc, body]),
    };

    let upserted = 0;
    const writer = createMemorySvmProjectionWriter();
    const counting = {
      ...writer,
      async upsertPassportEntities(rows: PassportEntityProjectionDraft[]) {
        upserted += rows.length;
        return writer.upsertPassportEntities(rows);
      },
    };

    await projectPayloadsIntoWriter(counting, [payload], state, [
      {
        id: `${FIXTURE_NAMESPACE}:ar://touched-only:digest`,
        namespace: FIXTURE_NAMESPACE,
        uri: "ar://touched-only",
        contentSha256: "ab".repeat(32),
        parsedJson: { vin: "VIN-0" },
        sourcePayloadId: payload.id,
        slot: 2,
        status: "captured",
        denorm: {
          vin: "VIN-0",
          make: "M",
          model: "X",
          year: 2024,
          mileageKm: 1,
          fuelType: "",
          bodyType: "",
          transmission: "",
          condition: "",
          vehicleType: "",
          colour: "",
          coverPhotoUri: "",
          locationLabel: "",
          locationPlaceId: "",
          locationCountryCode: "",
        },
      },
    ]);

    assert.equal(upserted, 1);
    assert.ok(upserted < N);
  });

  it("mint of a new token among a seeded census upserts only that passport", async () => {
    const state = emptyInlineProjectionState();
    for (let i = 0; i < 200; i++) {
      const row = draftEntity(i + 1, `VIN-${i + 1}`);
      state.entity.entities.set(row.id, row);
    }
    state.lastFoldedPayloadId = `${FIXTURE_NAMESPACE}:10:0:0`;

    const tokenId = globalTokenId(FIXTURE_NAMESPACE, 999);
    const disc = Buffer.from(PASSPORT_MINTED_DISC, "hex");
    const body = buildPassportMintedBody({
      tokenId,
      uri: "ar://new-mint",
    });
    const payload = {
      id: `${FIXTURE_NAMESPACE}:11:0:0`,
      namespace: FIXTURE_NAMESPACE,
      slot: 11,
      txIndexInBlock: 0,
      logIndex: 0,
      txSignature: "sig-mint",
      emittingProgram: "11111111111111111111111111111112",
      discriminator: disc,
      eventName: "PassportMinted",
      contractName: "KarPassport",
      payloadBytes: Buffer.concat([disc, body]),
    };

    let upsertedIds: string[] = [];
    const writer = createMemorySvmProjectionWriter();
    const counting = {
      ...writer,
      async upsertPassportEntities(rows: PassportEntityProjectionDraft[]) {
        upsertedIds = rows.map((r) => r.id);
        return writer.upsertPassportEntities(rows);
      },
    };

    await projectPayloadsIntoWriter(counting, [payload], state);
    assert.deepEqual(upsertedIds, [tokenId.toString()]);
  });
});
