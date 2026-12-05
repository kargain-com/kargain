import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SIGNED_ITEM_OVERHEAD_BYTES,
  estimateStorageUploadBytes,
  formatUploadSize,
  sumFileBytes,
} from "@/lib/storage/storage-upload-estimate";

describe("estimateStorageUploadBytes", () => {
  it("applies padding and signed-item overhead", () => {
    assert.equal(estimateStorageUploadBytes(0), SIGNED_ITEM_OVERHEAD_BYTES);
    assert.equal(
      estimateStorageUploadBytes(1000),
      Math.ceil(1150) + SIGNED_ITEM_OVERHEAD_BYTES,
    );
  });

  it("rounds the padded size up", () => {
    assert.equal(
      estimateStorageUploadBytes(1),
      Math.ceil(1.15) + SIGNED_ITEM_OVERHEAD_BYTES,
    );
  });
});

describe("sumFileBytes", () => {
  it("sums file sizes", () => {
    const files = [{ size: 100 }, { size: 250 }] as File[];
    assert.equal(sumFileBytes(files), 350);
  });

  it("an empty list sums to zero", () => {
    assert.equal(sumFileBytes([]), 0);
  });
});

describe("formatUploadSize", () => {
  it("formats human-readable sizes", () => {
    assert.equal(formatUploadSize(500), "500 B");
    assert.equal(formatUploadSize(2048), "2.0 KB");
    assert.equal(formatUploadSize(2 * 1024 * 1024), "2.0 MB");
  });

  it("switches unit at the 1 KB and 1 MB boundaries", () => {
    assert.equal(formatUploadSize(1023), "1023 B");
    assert.equal(formatUploadSize(1024), "1.0 KB");
    assert.equal(formatUploadSize(1024 * 1024 - 1), "1024.0 KB");
    assert.equal(formatUploadSize(1024 * 1024), "1.0 MB");
  });

  it("clamps negative and non-finite sizes to zero", () => {
    assert.equal(formatUploadSize(-1), "0 B");
    assert.equal(formatUploadSize(Number.NaN), "0 B");
    assert.equal(formatUploadSize(Number.POSITIVE_INFINITY), "0 B");
  });
});
