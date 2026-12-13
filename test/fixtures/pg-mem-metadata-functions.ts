/**
 * Functions the metadata join SQL uses that pg-mem does not implement.
 * Same results as Postgres for the inputs the join feeds them.
 */
import { DataType, type IMemoryDb } from "pg-mem";

export function registerMetadataJoinFunctions(db: IMemoryDb): void {
  db.public.registerFunction({
    name: "jsonb_typeof",
    args: [DataType.jsonb],
    returns: DataType.text,
    implementation: (value: unknown) =>
      value === null || value === undefined
        ? null
        : Array.isArray(value)
          ? "array"
          : typeof value,
  });
  db.public.registerFunction({
    name: "round",
    args: [DataType.decimal],
    returns: DataType.decimal,
    implementation: (value: number | null) =>
      value == null ? null : Math.round(value),
  });
  db.public.registerFunction({
    name: "btrim",
    args: [DataType.text],
    returns: DataType.text,
    implementation: (value: string | null) => (value == null ? null : value.trim()),
  });
}
