/**
 * `turboAddressesEqual` — sole Turbo deposit-address equality.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { turboAddressesEqual } from "@/lib/storage/turbo-http";

const EVM_LOWER = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const EVM_CHECKSUM = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const SVM = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

describe("turboAddressesEqual", () => {
  it("treats mixed-case well-formed EVM addresses as equal", () => {
    assert.equal(turboAddressesEqual(EVM_LOWER, EVM_CHECKSUM), true);
  });

  it("compares Solana base58 exactly", () => {
    assert.equal(turboAddressesEqual(SVM, SVM), true);
    assert.equal(turboAddressesEqual(SVM, SVM.toLowerCase()), false);
  });

  it("a malformed 0x string is not equal to a well-formed address", () => {
    const malformed = `${EVM_LOWER.slice(0, -1)}`;
    assert.equal(turboAddressesEqual(malformed, EVM_LOWER), false);
    assert.equal(turboAddressesEqual(EVM_LOWER, malformed), false);
  });

  it("identical malformed input is equal by exact match", () => {
    const malformed = "0xnot-an-address";
    assert.equal(turboAddressesEqual(malformed, malformed), true);
  });
});
