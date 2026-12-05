import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UserRejectedRequestError } from "viem";

import { formatPassportUploadError } from "../lib/passport/upload-passport-metadata.ts";
import {
  StorageDepositRefusal,
  storageDepositCauseCopy,
} from "../lib/storage/storage-deposit.ts";
import { StorageUploadRefusal } from "../lib/storage/storage-upload.ts";
import { walletRejectionCopy } from "../lib/web3/wallet-rejection.ts";

describe("formatPassportUploadError", () => {
  it("maps deposit_contract_wallet to sole deposit copy", () => {
    const message = formatPassportUploadError(
      new StorageDepositRefusal("deposit_contract_wallet"),
    );
    assert.equal(message, storageDepositCauseCopy("deposit_contract_wallet"));
    assert.match(message, /Smart contract wallets/i);
  });

  it("maps deposit_record_unreadable without raw Error.message", () => {
    const message = formatPassportUploadError(
      new StorageDepositRefusal("deposit_record_unreadable", {
        creditHolderName: "Turbo",
      }),
    );
    assert.equal(
      message,
      storageDepositCauseCopy("deposit_record_unreadable", {
        creditHolderName: "Turbo",
      }),
    );
    assert.match(message, /Take the deposit details to Turbo/);
    assert.match(message, /Do not deposit again/i);
  });

  it("maps upload refusals to sole upload copy", () => {
    const message = formatPassportUploadError(
      new StorageUploadRefusal("item_too_large"),
    );
    assert.match(message, /10 MB/);
  });

  it("maps user rejection to cancelled message", () => {
    const message = formatPassportUploadError(
      new UserRejectedRequestError(new Error("denied")),
    );
    assert.equal(message, walletRejectionCopy());
  });

  it("generic Error is one upload sentence — never err.message", () => {
    const message = formatPassportUploadError(
      new Error("402 error secret internals"),
    );
    assert.equal(message, "Upload failed. Please try again.");
    assert.equal(message.includes("402"), false);
  });
});
