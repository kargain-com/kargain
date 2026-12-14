/**
 * Shape comparison for recorded Ponder writer DDL (ADR 0021 / #133).
 * Per table: column names, types, defaults, nullability, and primary key.
 * Order-independent — not a text or provenance diff.
 */

export type ColumnShape = {
  name: string;
  type: string;
  /** Normalized default expression, or null when absent. */
  defaultExpr: string | null;
  notNull: boolean;
};

export type TableShape = {
  name: string;
  columns: ColumnShape[];
  primaryKey: string[];
};

function normalizeDefault(raw: string | undefined): string | null {
  if (raw == null) return null;
  let d = raw.trim();
  // Collapse ::numeric cast forms and quotes for stable compare.
  d = d.replace(/^'(.*)'::numeric$/i, "$1");
  d = d.replace(/::numeric$/i, "");
  d = d.replace(/^'(.*)'$/, "$1");
  return d;
}

function parseColumns(body: string): ColumnShape[] {
  const cols: ColumnShape[] = [];
  for (const line of body.split("\n")) {
    const t = line.trim().replace(/,$/, "");
    if (t === "" || t.startsWith("--")) continue;
    // name type [DEFAULT …] [NOT NULL]
    const m = t.match(
      /^([a-z_][a-z0-9_]*)\s+(\S+(?:\([^)]*\))?)\s*(.*)$/i,
    );
    if (!m) continue;
    const name = m[1]!;
    const type = m[2]!.toLowerCase();
    const rest = m[3] ?? "";
    const notNull = /\bNOT NULL\b/i.test(rest);
    const defM = rest.match(/\bDEFAULT\s+(.+?)(?:\s+NOT NULL)?$/i);
    cols.push({
      name,
      type,
      defaultExpr: normalizeDefault(defM?.[1]),
      notNull,
    });
  }
  return cols;
}

/** Parse fixture SQL into table shapes (passport / verifier). */
export function parseWriterDdlShape(sql: string): TableShape[] {
  const tables: TableShape[] = [];
  const createRe =
    /CREATE TABLE __SCHEMA__\.(\w+) \((.*?)\n\);/gs;
  let m: RegExpExecArray | null;
  while ((m = createRe.exec(sql)) != null) {
    const name = m[1]!;
    const columns = parseColumns(m[2]!);
    const pkM = sql.match(
      new RegExp(
        `ALTER TABLE ONLY __SCHEMA__\\.${name}\\s+ADD CONSTRAINT \\w+ PRIMARY KEY \\(([^)]+)\\)`,
        "s",
      ),
    );
    if (pkM == null) {
      throw new Error(`primary key missing for table ${name}`);
    }
    const primaryKey = pkM[1]!.split(",").map((s) => s.trim());
    tables.push({ name, columns, primaryKey });
  }
  return tables;
}

export function tableShapeKey(t: TableShape): string {
  const cols = [...t.columns]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      (c) =>
        `${c.name}:${c.type}:default=${c.defaultExpr ?? ""}:notNull=${c.notNull}`,
    )
    .join("|");
  const pk = [...t.primaryKey].sort().join(",");
  return `${t.name}#pk=${pk}#${cols}`;
}

export function shapesEqual(a: TableShape[], b: TableShape[]): boolean {
  if (a.length !== b.length) return false;
  const am = new Map(a.map((t) => [t.name, tableShapeKey(t)]));
  const bm = new Map(b.map((t) => [t.name, tableShapeKey(t)]));
  if (am.size !== bm.size) return false;
  for (const [name, key] of am) {
    if (bm.get(name) !== key) return false;
  }
  return true;
}

/** Human-readable shape mismatches (empty when equal). */
export function shapeMismatches(
  expected: TableShape[],
  actual: TableShape[],
): string[] {
  const out: string[] = [];
  const em = new Map(expected.map((t) => [t.name, t]));
  const am = new Map(actual.map((t) => [t.name, t]));
  for (const name of new Set([...em.keys(), ...am.keys()])) {
    const e = em.get(name);
    const a = am.get(name);
    if (e == null) {
      out.push(`unexpected table ${name}`);
      continue;
    }
    if (a == null) {
      out.push(`missing table ${name}`);
      continue;
    }
    if ([...e.primaryKey].sort().join() !== [...a.primaryKey].sort().join()) {
      out.push(
        `${name} primary key: expected (${e.primaryKey.join(",")}) got (${a.primaryKey.join(",")})`,
      );
    }
    const ec = new Map(e.columns.map((c) => [c.name, c]));
    const ac = new Map(a.columns.map((c) => [c.name, c]));
    for (const colName of new Set([...ec.keys(), ...ac.keys()])) {
      const x = ec.get(colName);
      const y = ac.get(colName);
      if (x == null) {
        out.push(`${name}.${colName}: unexpected column`);
        continue;
      }
      if (y == null) {
        out.push(`${name}.${colName}: missing column`);
        continue;
      }
      if (x.type !== y.type) {
        out.push(`${name}.${colName}: type expected ${x.type} got ${y.type}`);
      }
      if (x.defaultExpr !== y.defaultExpr) {
        out.push(
          `${name}.${colName}: default expected ${x.defaultExpr} got ${y.defaultExpr}`,
        );
      }
      if (x.notNull !== y.notNull) {
        out.push(
          `${name}.${colName}: nullability expected notNull=${x.notNull} got ${y.notNull}`,
        );
      }
    }
  }
  return out;
}

/** Plant helpers for negative controls. */
export function plantMissingColumn(
  shape: TableShape[],
  table: string,
  column: string,
): TableShape[] {
  return shape.map((t) =>
    t.name !== table
      ? t
      : { ...t, columns: t.columns.filter((c) => c.name !== column) },
  );
}

export function plantWrongType(
  shape: TableShape[],
  table: string,
  column: string,
  type: string,
): TableShape[] {
  return shape.map((t) =>
    t.name !== table
      ? t
      : {
          ...t,
          columns: t.columns.map((c) =>
            c.name === column ? { ...c, type } : c,
          ),
        },
  );
}

export function plantWrongDefault(
  shape: TableShape[],
  table: string,
  column: string,
  defaultExpr: string | null,
): TableShape[] {
  return shape.map((t) =>
    t.name !== table
      ? t
      : {
          ...t,
          columns: t.columns.map((c) =>
            c.name === column ? { ...c, defaultExpr } : c,
          ),
        },
  );
}

export function plantNullable(
  shape: TableShape[],
  table: string,
  column: string,
): TableShape[] {
  return shape.map((t) =>
    t.name !== table
      ? t
      : {
          ...t,
          columns: t.columns.map((c) =>
            c.name === column ? { ...c, notNull: false } : c,
          ),
        },
  );
}
