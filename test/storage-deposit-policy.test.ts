import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STORAGE_DEPOSIT_AMOUNT_NUMERATOR } from "@/lib/storage/storage-deposit";
import { deleteV1IrysDepositKeys, createMemoryStorageDepositRecordStore } from "@/lib/storage/storage-deposit-record";

describe("storage-deposit-policy", () => {
  it("keeps 11/10 buffer constants", () => {
    assert.equal(STORAGE_DEPOSIT_AMOUNT_NUMERATOR, 11n);
  });
  it("deletes v1 irys keys", () => {
    const store = createMemoryStorageDepositRecordStore();
    store.setItem("kargain:irys-deposit:x", "{}");
    deleteV1IrysDepositKeys(store);
    assert.equal(store.getItem("kargain:irys-deposit:x").kind, "absent");
  });
});
