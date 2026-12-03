import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateStorageUploadBytes, formatUploadSize, sumFileBytes } from "@/lib/storage/storage-upload-estimate";

describe("storage-upload-estimate", () => {
  it("sums and formats", () => {
    assert.equal(sumFileBytes([{ size: 100 }, { size: 50 }]), 150);
    assert.equal(formatUploadSize(512), "512 B");
    assert.ok(estimateStorageUploadBytes(1000) > 1000);
  });
});
