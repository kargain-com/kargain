/**
 * Policy (ADR 0020 §e): SVM ingest and projection capture/read no metadata, and the
 * raw metadata_snapshot capture machinery (writer API, types, module, DDL, startup form
 * assertions) is deleted. The live production table stays untouched (ADR 0005): no
 * source here creates, writes, asserts, or drops it.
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
  "lib/svm/metadata-snapshot.ts",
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

/** Capture machinery that must not exist anywhere in the ingest writer, DDL, or test writer. */
const ABSENT_MACHINERY = [
  /insertMetadataSnapshots?\b/,
  /\bMetadataSnapshot(Draft|Status)\b/,
  /\bmetadataSnapshots\b/,
  /\bmetadataSnapshotRowId\b/,
  /\brequireCapturedContentDigest\b/,
  /\bassertSvmRawMetadataSnapshotForm\b/,
  /lib\/svm\/metadata-snapshot/,
  /metadata_snapshot/,
];

const MACHINERY_SOURCES = [
  "svm-ingest/svm-raw-writer.ts",
  "svm-ingest/db/schema.sql",
  "test/svm-ingest-memory-writer.ts",
];

const MACHINERY_SCAN_DIRS = ["lib/svm", "svm-ingest"];

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name === "target") continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) {
      walk(p, out);
    } else if (/\.(ts|tsx|sql)$/.test(name)) {
      out.push(p);
    }
  }
}

function machineryHits(rel: string, text: string): string[] {
  return ABSENT_MACHINERY.filter((re) => re.test(text)).map(
    (re) => `${rel} ~ ${re}`,
  );
}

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

  it("old capture modules are deleted", () => {
    for (const rel of DELETED_MODULES) {
      assert.ok(!fs.existsSync(path.join(ROOT, rel)), rel);
    }
  });

  it("metadata_snapshot writer API, types, DDL, and form assertions are absent", () => {
    const hits: string[] = [];
    for (const rel of MACHINERY_SOURCES) {
      hits.push(
        ...machineryHits(rel, fs.readFileSync(path.join(ROOT, rel), "utf8")),
      );
    }
    for (const dir of MACHINERY_SCAN_DIRS) {
      const files: string[] = [];
      walk(path.join(ROOT, dir), files);
      for (const file of files) {
        hits.push(
          ...machineryHits(
            path.relative(ROOT, file),
            fs.readFileSync(file, "utf8"),
          ),
        );
      }
    }
    assert.deepEqual(
      [...new Set(hits)],
      [],
      `metadata_snapshot capture machinery must stay deleted:\n${hits.join("\n")}`,
    );
  });

  it("raw writer exposes no metadata insert API", async () => {
    const { createSvmRawWriter } = await import("../svm-ingest/svm-raw-writer.js");
    const writer = createSvmRawWriter({} as never);
    const keys = Object.keys(writer).filter((k) => /metadata/i.test(k));
    assert.deepEqual(keys, []);
  });

  it("constructed violation: a retired symbol in a projection path fails the scan", () => {
    const dirty = 'import { x } from "./capture-metadata-at-ingest.js";';
    assert.ok(RETIRED_SYMBOLS.some((symbol) => dirty.includes(symbol)));
    const dirtyFetch = 'import { fetch } from "undici";\nawait fetch("https://example.com");';
    assert.ok(/fetch\s*\(/.test(dirtyFetch));
  });

  it("constructed violation: re-added writer API, type, DDL, or form assertion goes red", () => {
    const planted = [
      "insertMetadataSnapshot: (row: MetadataSnapshotDraft) => Promise<boolean>;",
      'import type { MetadataSnapshotDraft } from "../lib/svm/metadata-snapshot.js";',
      "CREATE TABLE IF NOT EXISTS kargain_svm_raw.metadata_snapshot (id TEXT);",
      "await assertSvmRawMetadataSnapshotForm(pool);",
    ];
    for (const text of planted) {
      assert.ok(machineryHits("planted", text).length > 0, text);
    }
    assert.deepEqual(
      machineryHits("clean", "CREATE TABLE IF NOT EXISTS kargain_svm_raw.ingest_cursor (id TEXT);"),
      [],
    );
  });
});
