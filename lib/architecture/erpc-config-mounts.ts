/**
 * Sole owner of the read-only file set the eRPC container may mount (ADR 0022 §h).
 * File-by-file — never the repository root (secrets live there: `.env`, keypairs).
 *
 * The list is the static-import closure of the evidence TypeScript configs, the
 * production entry, and the data-only writer-transport owner.
 * Guard: test/erpc-config-mounts-policy.test.ts.
 */

/** Repo-relative paths mounted into the eRPC container at the same relative path under `/work`. */
export const ERPC_CONFIG_MOUNT_PATHS = [
  "lib/architecture/erpc-writer-transport.ts",
  "lib/architecture/erpc-upstream-config.ts",
  "scripts/erpc/config/production.ts",
  "scripts/erpc-adr-evidence/config/harness-tables.ts",
  "scripts/erpc-adr-evidence/config/design.ts",
  "scripts/erpc-adr-evidence/config/budget-exhaust.ts",
  "scripts/erpc-adr-evidence/config/budget-plus-floor.ts",
  "scripts/erpc-adr-evidence/config/missing-history-only.ts",
  "scripts/erpc-adr-evidence/config/plant-low-floor.ts",
  "scripts/erpc-adr-evidence/config/plant-empty-logs.ts",
  "scripts/erpc-adr-evidence/config/plant-cache-disabled.ts",
  "scripts/erpc-adr-evidence/config/archive.ts",
  "scripts/erpc-adr-evidence/config/plant-archive-latest-cut.ts",
  "scripts/erpc-adr-evidence/config/plant-archive-tolerance-zero.ts",
] as const;

export type ErpcConfigMountPath = (typeof ERPC_CONFIG_MOUNT_PATHS)[number];

/**
 * Production Compose mounts only the production entry's static-import closure
 * (ADR 0022 §h / #145). Evidence harness mounts the full owner list.
 */
export const ERPC_PRODUCTION_CONFIG_MOUNT_PATHS = [
  "lib/architecture/erpc-writer-transport.ts",
  "lib/architecture/erpc-upstream-config.ts",
  "scripts/erpc/config/production.ts",
] as const satisfies readonly ErpcConfigMountPath[];

/** Container workdir that preserves relative imports between mounted files. */
export const ERPC_CONFIG_CONTAINER_ROOT = "/work" as const;

/** Absolute path inside the container for a repo-relative mount. */
export function erpcConfigContainerPath(repoRelative: string): string {
  return `${ERPC_CONFIG_CONTAINER_ROOT}/${repoRelative.replace(/^\//, "")}`;
}
