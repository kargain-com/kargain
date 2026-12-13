import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parsePonderPassport } from "../lib/passport/fetch-passport-detail.ts";

const BASE = {
  id: "1",
  chainId: 84532,
  entityOrigin: "minted",
  custodyChain: 84532,
  owner: "0x1111111111111111111111111111111111111111",
  status: "VERIFIED",
  verifier: "",
  verifiedAt: "0",
  tokenUri: "ar://x",
  vin: "",
  make: "",
  model: "",
  year: 0,
  mileageKm: 0,
  lastDisputer: "",
  disputeReason: "",
  disputeWithdrawnAt: "0",
  lastVerificationResetAt: "0",
  vinCheck: "no_duplicate_found",
  lastMetadataChangeAt: "0",
  verificationResetCount: 0,
  hadDispute: false,
  lastDisputeResolvedAt: "0",
  lastDisputeTerminal: "",
  disputeOpenedAt: "0",
  fuelType: "",
  bodyType: "",
  transmission: "",
  createdAt: "0",
  updatedAt: "0",
  records: [],
  uriHistory: [],
};

describe("parsePonderPassport custody", () => {
  it("accepts minted entity with resolved custody", () => {
    const parsed = parsePonderPassport(BASE);
    assert.ok(parsed);
    assert.equal(parsed!.entityOrigin, "minted");
  });

  it("parses each vinCheck value", () => {
    for (const vinCheck of ["duplicate", "no_duplicate_found", "unknown"] as const) {
      assert.equal(parsePonderPassport({ ...BASE, vinCheck })?.vinCheck, vinCheck);
    }
  });

  it("reads a missing, boolean or unrecognised vinCheck as unknown", () => {
    const { vinCheck: _drop, ...rest } = BASE;
    assert.equal(parsePonderPassport(rest)?.vinCheck, "unknown");
    assert.equal(parsePonderPassport({ ...BASE, vinCheck: false })?.vinCheck, "unknown");
    assert.equal(parsePonderPassport({ ...BASE, vinCheck: "clean" })?.vinCheck, "unknown");
    assert.equal(parsePonderPassport({ ...BASE, duplicateVin: false })?.vinCheck, "no_duplicate_found");
  });

  it("refuses pre_mint discriminant — never found from emptiness", () => {
    assert.equal(
      parsePonderPassport({ ...BASE, entityOrigin: "pre_mint", owner: "" }),
      null,
    );
    assert.equal(parsePonderPassport({ ...BASE, entityOrigin: "pre_mint" }), null);
  });

  it("refuses unlabeled entityOrigin", () => {
    const { entityOrigin: _drop, ...rest } = BASE;
    assert.equal(parsePonderPassport(rest), null);
  });

  it("parses origin chainId and custodyChain", () => {
    const parsed = parsePonderPassport({
      ...BASE,
      chainId: 84532,
      custodyChain: 11155111,
    });
    assert.ok(parsed);
    assert.equal(parsed.chainId, 84532);
    assert.equal(parsed.custodyChain, 11155111);
  });

  it("fail-closes when custody answer missing", () => {
    const { custodyChain: _, ...rest } = BASE;
    assert.equal(parsePonderPassport(rest), null);
  });

  it("parses unresolved custody envelope", () => {
    const parsed = parsePonderPassport({
      ...BASE,
      custodyChain: null,
      custodyUnresolved: "departure_without_arrival",
    });
    assert.ok(parsed);
    assert.equal(parsed.custodyChain, null);
    assert.equal(parsed.custodyUnresolved, "departure_without_arrival");
  });

  it("fail-closes when chainId missing", () => {
    const { chainId: _, ...rest } = BASE;
    assert.equal(parsePonderPassport(rest), null);
  });

  it("refuses owner that cannot normalize for the namespace", () => {
    assert.equal(
      parsePonderPassport({
        ...BASE,
        owner: "not-a-protocol-address!!!",
      }),
      null,
    );
  });

  it("mints checksummed EVM owner on parse", () => {
    const parsed = parsePonderPassport({
      ...BASE,
      owner: "0x1111111111111111111111111111111111111111",
    });
    assert.ok(parsed);
    assert.equal(parsed!.owner, "0x1111111111111111111111111111111111111111");
  });
});
