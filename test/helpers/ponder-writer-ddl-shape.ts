/**
 * ADR 0021 / #133: writer DDL shape from the Postgres catalog.
 * Fixtures are applied to scratch schemas; comparison uses format_type,
 * pg_get_expr, attnotnull, and pg_constraint — never a text/regex parse
 * (docs/engineering/evidence.md).
 */

import type pg from "pg";

export type ColumnShape = {
  name: string;
  type: string;
  /** Catalog default expression, or null when absent. */
  defaultExpr: string | null;
  notNull: boolean;
};

export type TableShape = {
  name: string;
  columns: ColumnShape[];
  primaryKey: string[];
};

const EXPECTED_TABLES = ["passport", "verifier"] as const;

/** Replace `__SCHEMA__` and apply fixture SQL into an empty schema. */
export async function applyWriterDdlFixture(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  sqlWithPlaceholder: string,
): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
  await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
  const sql = sqlWithPlaceholder.replaceAll("__SCHEMA__", schema);
  await client.query(sql);
}

export async function dropScratchSchema(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
}

/**
 * Read passport + verifier shape from the catalog.
 * Throws when either required table is absent (empty side must not compare green).
 */
export async function readWriterDdlShapeFromCatalog(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<TableShape[]> {
  const tables = await client.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind = 'r'
     ORDER BY c.relname`,
    [schema],
  );
  const names = new Set(tables.rows.map((r) => r.relname));
  for (const need of EXPECTED_TABLES) {
    if (!names.has(need)) {
      throw new Error(
        `writer DDL shape: table ${need} absent from schema ${schema}`,
      );
    }
  }

  const cols = await client.query<{
    table_name: string;
    column_name: string;
    typ: string;
    default_expr: string | null;
    not_null: boolean;
  }>(
    `SELECT c.relname AS table_name,
            a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS typ,
            pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
            a.attnotnull AS not_null
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef ad
       ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
     WHERE n.nspname = $1
       AND c.relkind = 'r'
       AND a.attnum > 0
       AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
    [schema],
  );

  const pks = await client.query<{
    table_name: string;
    column_name: string;
    ord: string;
  }>(
    `SELECT c.relname AS table_name,
            a.attname AS column_name,
            k.ord::text AS ord
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
     JOIN pg_attribute a
       ON a.attrelid = c.oid AND a.attnum = k.attnum
     WHERE n.nspname = $1 AND con.contype = 'p'
     ORDER BY c.relname, k.ord`,
    [schema],
  );

  const byTable = new Map<string, TableShape>();
  for (const name of EXPECTED_TABLES) {
    byTable.set(name, { name, columns: [], primaryKey: [] });
  }
  for (const row of cols.rows) {
    const t = byTable.get(row.table_name);
    if (t == null) continue;
    t.columns.push({
      name: row.column_name,
      type: row.typ,
      defaultExpr: row.default_expr,
      notNull: row.not_null,
    });
  }
  for (const row of pks.rows) {
    const t = byTable.get(row.table_name);
    if (t == null) continue;
    t.primaryKey.push(row.column_name);
  }
  for (const name of EXPECTED_TABLES) {
    const t = byTable.get(name)!;
    if (t.primaryKey.length === 0) {
      throw new Error(
        `writer DDL shape: primary key absent for ${schema}.${name}`,
      );
    }
  }
  return EXPECTED_TABLES.map((n) => byTable.get(n)!);
}

/** Empty either side is never equal. */
export function shapesEqual(a: TableShape[], b: TableShape[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return shapeMismatches(a, b).length === 0;
}

export function shapeMismatches(
  expected: TableShape[],
  actual: TableShape[],
): string[] {
  const out: string[] = [];
  if (expected.length === 0) out.push("expected side has no tables");
  if (actual.length === 0) out.push("actual side has no tables");
  if (out.length > 0) return out;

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
    if (e.primaryKey.join(",") !== a.primaryKey.join(",")) {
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

/** Apply fixture to two scratch schemas and compare catalog shapes. */
export async function compareAppliedWriterDdl(
  client: pg.Pool | pg.PoolClient,
  expectedSql: string,
  actualSql: string,
  scratchPrefix = "ddl_shape",
): Promise<string[]> {
  const left = `${scratchPrefix}_a`;
  const right = `${scratchPrefix}_b`;
  try {
    await applyWriterDdlFixture(client, left, expectedSql);
    await applyWriterDdlFixture(client, right, actualSql);
    const e = await readWriterDdlShapeFromCatalog(client, left);
    const a = await readWriterDdlShapeFromCatalog(client, right);
    return shapeMismatches(e, a);
  } finally {
    await dropScratchSchema(client, left);
    await dropScratchSchema(client, right);
  }
}

function quoteIdent(ident: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(ident)) {
    throw new Error(`refusing non-identifier schema name: ${ident}`);
  }
  return ident;
}

/** Plant helpers: mutate catalog after a correct apply (engine-owned). */
export async function plantMissingColumn(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)} DROP COLUMN ${quoteIdent(column)}`,
  );
}

export async function plantExtraColumn(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)} ADD COLUMN ${quoteIdent(column)} text`,
  );
}

export async function plantWrongType(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
  type: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)}
     ALTER COLUMN ${quoteIdent(column)} TYPE ${type}
     USING ${quoteIdent(column)}::text::${type}`,
  );
}

export async function plantWrongDefault(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
  defaultSql: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)}
     ALTER COLUMN ${quoteIdent(column)} SET DEFAULT ${defaultSql}`,
  );
}

export async function plantNullable(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
): Promise<void> {
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)}
     ALTER COLUMN ${quoteIdent(column)} DROP NOT NULL`,
  );
}

export async function plantChangedPrimaryKey(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  columns: string[],
): Promise<void> {
  const pk = await client.query<{ conname: string }>(
    `SELECT con.conname
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'p'`,
    [schema, table],
  );
  const conname = pk.rows[0]?.conname;
  if (conname == null) {
    throw new Error(`no primary key on ${schema}.${table}`);
  }
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)}
     DROP CONSTRAINT ${quoteIdent(conname)}`,
  );
  const cols = columns.map(quoteIdent).join(", ");
  await client.query(
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table)}
     ADD PRIMARY KEY (${cols})`,
  );
}
