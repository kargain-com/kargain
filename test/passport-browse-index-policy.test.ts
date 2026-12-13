/**
 * Every passport index in ponder.schema.ts and every browse index on the
 * kargain_metadata document must match a real browse predicate/order key.
 * Document predicates without an index are listed, never implicit.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PASSPORT_BROWSE_INDEXES,
  PASSPORT_BROWSE_UNINDEXED_ILIKE,
  PASSPORT_DOCUMENT_BROWSE_INDEXES,
  PASSPORT_DOCUMENT_UNINDEXED_BROWSE,
} from "../src/lib/passport-browse-index-contract.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = path.join(ROOT, "ponder.schema.ts");
const METADATA_SCHEMA = path.join(ROOT, "lib/metadata-capture/schema.ts");
const BROWSE = path.join(ROOT, "src/lib/passport-entity-browse-sql.ts");
const MIGRATION = path.join(ROOT, "docs/indexer/MIGRATION-V2.md");

type DeclaredIndex = {
  schemaKey: string;
  form: "column" | "lower";
  column: string;
};

function snake(jsField: string): string {
  return jsField.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** Parse passport table index().on(...) declarations from ponder.schema.ts. */
function parsePassportSchemaIndexes(source: string): DeclaredIndex[] {
  const passportBlock = source.match(
    /export const passport = onchainTable\([\s\S]*?\n\);\n\nexport const passportUriHistory/,
  );
  assert.ok(passportBlock, "passport onchainTable block not found");
  const block = passportBlock[0];
  const out: DeclaredIndex[] = [];
  const re =
    /(\w+Idx):\s*index\(\)\.on\((?:sql`lower\(\$\{table\.(\w+)\}\)`|table\.(\w+))\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) != null) {
    const schemaKey = m[1];
    if (m[2]) {
      out.push({ schemaKey, form: "lower", column: m[2] });
    } else {
      out.push({ schemaKey, form: "column", column: m[3]! });
    }
  }
  return out;
}

/** `p.<column>` references in the browse filter and order builders. */
function browsePassportColumns(source: string): Set<string> {
  const start = source.indexOf("export function buildBrowseFilterConditions");
  const end = source.indexOf("function mapConsignmentRow");
  assert.ok(start >= 0 && end > start, "browse predicate block not found");
  const cols = new Set<string>();
  for (const m of source.slice(start, end).matchAll(/\bp\.([a-z_]+)/g)) {
    cols.add(m[1]!);
  }
  return cols;
}

describe("passport browse index ↔ predicate policy", () => {
  it("ponder.schema.ts passport indexes match PASSPORT_BROWSE_INDEXES exactly", () => {
    const declared = parsePassportSchemaIndexes(fs.readFileSync(SCHEMA, "utf8"));
    const expected = PASSPORT_BROWSE_INDEXES.map((e) => ({
      schemaKey: e.schemaKey,
      form: e.form,
      column: e.column,
    }));
    assert.deepEqual(
      declared,
      expected,
      "ponder.schema.ts passport indexes must match PASSPORT_BROWSE_INDEXES (orphan index or form mismatch)",
    );
  });

  it("document browse indexes are declared by the capture store DDL", () => {
    const ddl = fs.readFileSync(METADATA_SCHEMA, "utf8");
    for (const entry of PASSPORT_DOCUMENT_BROWSE_INDEXES) {
      const column = entry.form === "lower" ? `lower(${entry.column})` : entry.column;
      assert.match(
        ddl,
        new RegExp(
          `CREATE INDEX IF NOT EXISTS ${entry.indexName}\\s+ON \\$\\{METADATA_SCHEMA\\}\\.passport_document \\(${column.replace(/[()]/g, "\\$&")}\\)`,
        ),
        `${entry.indexName} missing from lib/metadata-capture/schema.ts`,
      );
    }
  });

  it("every browse predicate column is indexed or listed as unindexed", () => {
    const used = browsePassportColumns(fs.readFileSync(BROWSE, "utf8"));
    const allowed = new Set<string>([
      ...PASSPORT_BROWSE_INDEXES.map((e) => snake(e.column)),
      ...PASSPORT_DOCUMENT_BROWSE_INDEXES.map((e) => snake(e.column)),
      ...PASSPORT_DOCUMENT_UNINDEXED_BROWSE.map(snake),
      ...PASSPORT_BROWSE_UNINDEXED_ILIKE.filter((c) => c !== "search").map(snake),
    ]);
    for (const col of used) {
      assert.ok(allowed.has(col), `browse predicate p.${col} is not in the index contract`);
    }
  });

  it("no browse index or unindexed entry is orphaned", () => {
    const used = browsePassportColumns(fs.readFileSync(BROWSE, "utf8"));
    const listed = [
      ...PASSPORT_BROWSE_INDEXES.map((e) => snake(e.column)),
      ...PASSPORT_DOCUMENT_BROWSE_INDEXES.map((e) => snake(e.column)),
      ...PASSPORT_DOCUMENT_UNINDEXED_BROWSE.map(snake),
    ];
    for (const col of listed) {
      assert.ok(used.has(col), `${col} is in the contract but no browse predicate reads it`);
    }
  });

  it("colour and search stay unindexed and are documented", () => {
    const declared = parsePassportSchemaIndexes(fs.readFileSync(SCHEMA, "utf8"));
    assert.ok(
      !declared.some((d) => d.column === "colour"),
      "colour must not be indexed (ILIKE %…%)",
    );
    assert.deepEqual([...PASSPORT_BROWSE_UNINDEXED_ILIKE], ["colour", "search"]);

    const migration = fs.readFileSync(MIGRATION, "utf8");
    assert.match(migration, /colour/i);
    assert.match(migration, /search/i);
    assert.match(migration, /50k/);
    assert.match(migration, /pg_trgm|ILIKE/i);
  });
});
