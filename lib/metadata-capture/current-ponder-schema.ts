/**
 * The Ponder writer schema the live API serves (ADR 0016 current ref).
 * Read from `.ponder-deploy/state.json` — never every owned schema name.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const OWNED_SCHEMA_RE = /^(?:kargain|k_[0-9a-f]{40})$/;

export type CurrentPonderSchemaSource = {
  schema: string;
  path: string;
};

function refSchema(ref: {
  indexing: string | null;
}): string {
  if (ref.indexing === null) return "kargain";
  return `k_${ref.indexing.slice(0, 40)}`;
}

/**
 * Resolve the current writer schema from deploy state.
 * Default paths: cwd `.ponder-deploy/state.json`, then `/opt/kargain/...`.
 */
export function readCurrentPonderWriterSchema(
  statePaths: readonly string[] = [
    resolve(process.cwd(), ".ponder-deploy/state.json"),
    "/opt/kargain/.ponder-deploy/state.json",
  ],
): CurrentPonderSchemaSource | null {
  for (const path of statePaths) {
    if (!existsSync(path)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }
    const current = (raw as { current?: unknown }).current;
    if (current == null || typeof current !== "object" || Array.isArray(current)) {
      continue;
    }
    const indexing = (current as { indexing?: unknown }).indexing;
    if (!(indexing === null || typeof indexing === "string")) continue;
    if (typeof indexing === "string" && !/^[0-9a-f]{64}$/.test(indexing)) {
      continue;
    }
    const schema = refSchema({ indexing });
    if (!OWNED_SCHEMA_RE.test(schema)) continue;
    return { schema, path };
  }
  return null;
}
