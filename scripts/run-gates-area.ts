/**
 * Derived `pnpm gates:<area>` — runs that area's gates in canonical CI order.
 * Gate lists: lib/architecture/ci-verify-partition AREA_GATE_MAP.
 * Execution: scripts/lib/run-gates (shared with gates:pr).
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AREA_KEYS,
  areaGatesInCiOrder,
  type AreaKey,
} from "../lib/architecture/ci-verify-partition.ts";
import { runGatesInOrder } from "./lib/run-gates.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function isAreaKey(value: string): value is AreaKey {
  return (AREA_KEYS as readonly string[]).includes(value);
}

function main(): void {
  const areaArg = process.argv[2];
  if (areaArg == null || !isAreaKey(areaArg)) {
    console.error(
      `gates:area: expected one of ${AREA_KEYS.join("|")}; got ${areaArg ?? "(missing)"}`,
    );
    process.exit(1);
  }
  const gates = areaGatesInCiOrder(areaArg);
  if (gates.length === 0) {
    console.error(`gates:${areaArg}: area gate list is empty — refusing`);
    process.exit(1);
  }
  const result = runGatesInOrder({
    label: areaArg,
    gates,
    cwd: ROOT,
  });
  if (!result.ok) process.exit(result.exitCode);
}

main();
