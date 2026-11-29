/**
 * Derived `pnpm gates:<area>` — runs that area's gates in canonical CI order.
 * Gate lists are never hand-maintained; sole owner is
 * lib/architecture/ci-verify-partition AREA_GATE_MAP.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AREA_KEYS,
  areaGatesInCiOrder,
  type AreaKey,
} from "../lib/architecture/ci-verify-partition.ts";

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
  for (const gate of gates) {
    console.log(`gates:${areaArg}: running pnpm ${gate}`);
    const result = spawnSync("pnpm", [gate], {
      cwd: ROOT,
      stdio: "inherit",
      env: process.env,
      shell: false,
    });
    if (result.error) {
      console.error(result.error);
      process.exit(1);
    }
    const status = result.status === null ? 1 : result.status;
    if (status !== 0) {
      process.exit(status);
    }
  }
}

main();
