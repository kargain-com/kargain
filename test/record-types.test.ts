import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DISPUTE_WITHDRAWN_PREFIX } from "../lib/passport/dispute-withdrawn-record.ts";
import {
  getDisputeBannerText,
  getRecordDisplay,
  isOpeningDisputeRecord,
} from "../lib/passport/record-types.ts";
import type { PonderPassportRecord } from "../lib/types/ponder.ts";
import { mintProtocolOwner } from "../lib/web3/protocol-address.ts";

const ownerRaw = mintProtocolOwner(
  84532,
  "0x1111111111111111111111111111111111111111",
);
const disputerRaw = mintProtocolOwner(
  84532,
  "0x2222222222222222222222222222222222222222",
);
const thirdPartyRaw = mintProtocolOwner(
  84532,
  "0x3333333333333333333333333333333333333333",
);
if (ownerRaw == null || disputerRaw == null || thirdPartyRaw == null) {
  throw new Error("fixture owner mint refused");
}
const owner = ownerRaw;
const disputer = disputerRaw;
const thirdParty = thirdPartyRaw;

function record(
  partial: Partial<PonderPassportRecord> & Pick<PonderPassportRecord, "recordType">,
): PonderPassportRecord {
  return {
    id: "1",
    tokenId: "0",
    author: owner,
    description: "",
    evidenceCID: "",
    timestamp: "1000",
    ...partial,
  };
}

const ctx = {
  namespace: 84532,
  passportOwner: owner,
  lastDisputer: disputer,
  disputeReason: "Odometer mismatch",
};

describe("isOpeningDisputeRecord", () => {
  it("matches the on-chain dispute record by author and reason", () => {
    assert.equal(
      isOpeningDisputeRecord(
        record({
          recordType: "discrepancy",
          author: disputer,
          description: "Odometer mismatch",
        }),
        ctx,
      ),
      true,
    );
  });

  it("rejects lightweight discrepancy reports from third parties", () => {
    assert.equal(
      isOpeningDisputeRecord(
        record({
          recordType: "discrepancy",
          author: thirdParty,
          description: "Paint color looks wrong",
        }),
        ctx,
      ),
      false,
    );
  });
});

describe("getRecordDisplay", () => {
  it("labels service and attestation records", () => {
    const service = getRecordDisplay(record({ recordType: "service" }), ctx);
    assert.equal(service.label, "Service history");
    assert.equal(service.severity, "neutral");

    const attestation = getRecordDisplay(record({ recordType: "attestation" }), ctx);
    assert.equal(attestation.label, "Verifier attestation");
    assert.equal(attestation.severity, "success");
  });

  it("labels owner service record types with neutral severity", () => {
    const cases: Array<{ recordType: string; label: string }> = [
      { recordType: "repair", label: "Repair" },
      { recordType: "inspection", label: "Inspection" },
      { recordType: "purchase", label: "Purchase / ownership change" },
      { recordType: "other", label: "Other" },
    ];

    for (const { recordType, label } of cases) {
      const display = getRecordDisplay(record({ recordType }), ctx);
      assert.equal(display.label, label);
      assert.equal(display.severity, "neutral");
    }
  });

  it("marks owner-initiated dispute opening", () => {
    const display = getRecordDisplay(
      record({
        recordType: "discrepancy",
        author: owner,
        description: "Odometer mismatch",
      }),
      { ...ctx, lastDisputer: owner },
    );

    assert.equal(display.label, "Dispute opened");
    assert.deepEqual(display.badges, ["Owner-initiated"]);
  });

  it("labels dispute withdrawal separately from opening dispute", () => {
    const display = getRecordDisplay(
      record({
        recordType: "discrepancy",
        author: disputer,
        description: `${DISPUTE_WITHDRAWN_PREFIX} withdrawn`,
      }),
      ctx,
    );

    assert.equal(display.label, "Dispute withdrawn");
    assert.equal(display.severity, "info");
  });

  it("labels third-party discrepancy as a light report", () => {
    const display = getRecordDisplay(
      record({
        recordType: "discrepancy",
        author: thirdParty,
        description: "Possible tampering",
      }),
      ctx,
    );

    assert.equal(display.label, "Discrepancy report");
    assert.deepEqual(display.badges, []);
  });

  it("builds evidence references from ar:// URIs", () => {
    const id = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
    const display = getRecordDisplay(
      record({
        recordType: "service",
        evidenceCID: `ar://${id}`,
      }),
      ctx,
    );

    assert.deepEqual(display.evidence, {
      kind: "arweave",
      namespace: 84532,
      id,
    });
  });

  it("names no_storage_row for a namespace without a storage row", () => {
    const id = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
    const display = getRecordDisplay(
      record({
        recordType: "service",
        evidenceCID: `ar://${id}`,
      }),
      { ...ctx, namespace: 8453 },
    );

    assert.deepEqual(display.evidence, {
      kind: "absent",
      reason: "no_storage_row",
    });
  });
});

describe("getDisputeBannerText", () => {
  it("prefers indexed disputeReason over generic fallback", () => {
    assert.equal(
      getDisputeBannerText({
        disputeReason: "  VIN typo  ",
        fallback: "Generic banner",
      }),
      "VIN typo",
    );
  });

  it("uses fallback when disputeReason is empty", () => {
    assert.equal(
      getDisputeBannerText({ disputeReason: "", fallback: "Generic banner" }),
      "Generic banner",
    );
  });
});
