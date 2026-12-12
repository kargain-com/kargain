/**
 * Policy (ADR 0020 §e): SVM ingest and projection capture/read no metadata; the raw
 * metadata_snapshot table and its writer stay (ADR 0005).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PROJECTION_PATHS = [
  "lib/svm/project-raw-to-projection.ts",
  "svm-ingest/projection-rebuild.ts",
  "svm-ingest/projection-projector.ts",
  "lib/svm/passport-entity-projection.ts",
  "lib/svm/raw-replay-digest.ts",
  "svm-ingest/ingest-loop.ts",
];

const DELETED_MODULES = [
  "lib/svm/capture-metadata-at-ingest.ts",
  "lib/svm/ingest-metadata-capture.ts",
];

const RETIRED_SYMBOLS = [
  "capture-metadata-at-ingest",
  "ingest-metadata-capture",
  "metadataSnapshotsForPayloads",
  "buildMetadataSnapshotDraft",
  "MetadataFetcher",
  "metadataFetcher",
  "insertMetadataSnapshots",
  "loadMetadataSnapshotsIntoState",
  "applyMetadataDenorm",
  "recomputeSvmDuplicateVin",
  "fetchMetadataSnapshotsOrdered",
  "denormByUri",
  "metadata_snapshot",
  "fetchMetadataFromUri",
  "fetchMetadataForUri",
];

const RAW_WRITER = path.join(ROOT, "svm-ingest/svm-raw-writer.ts");

describe("svm metadata snapshot policy", () => {
  it("ingest and projection modules neither capture nor read metadata", () => {
    for (const rel of PROJECTION_PATHS) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      for (const symbol of RETIRED_SYMBOLS) {
        assert.ok(!src.includes(symbol), `${rel} mentions ${symbol}`);
      }
      assert.ok(!/fetch\s*\(/.test(src), rel);
    }
  });

  it("old inline capture modules are deleted", () => {
    for (const rel of DELETED_MODULES) {
      assert.ok(!fs.existsSync(path.join(ROOT, rel)), rel);
    }
  });

  it("raw writer is sole INSERT owner for metadata_snapshot", () => {
    const src = fs.readFileSync(RAW_WRITER, "utf8");
    assert.ok(src.includes("insertMetadataSnapshot"));
    assert.ok(src.includes("metadata_snapshot"));
  });

  it("constructed violation: a retired symbol in a projection path fails the scan", () => {
    const dirty = 'import { x } from "./capture-metadata-at-ingest.js";';
    assert.ok(RETIRED_SYMBOLS.some((symbol) => dirty.includes(symbol)));
    const dirtyFetch = 'import { fetch } from "undici";\nawait fetch("https://example.com");';
    assert.ok(/fetch\s*\(/.test(dirtyFetch));
  });
});
