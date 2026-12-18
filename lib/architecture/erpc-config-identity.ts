/**
 * Sole owner of the eRPC configuration identity (ADR 0022 §h / #138).
 *
 * Digest of the image pin plus the byte contents of every production mount
 * path from {@link ERPC_PRODUCTION_CONFIG_MOUNT_PATHS} — never a second path
 * list. A provider/config change that does not touch the writer executable
 * still changes this identity so the deploy can recreate `erpc`.
 *
 * Guard: test/erpc-config-identity-policy.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ERPC_PRODUCTION_CONFIG_MOUNT_PATHS } from "./erpc-config-mounts";
import { erpcImageRef } from "./erpc-pin";

/** Repo-relative path of the last-applied digest under `.ponder-deploy/`. */
export const ERPC_APPLIED_IDENTITY_RELATIVE_PATH =
  ".ponder-deploy/erpc-identity" as const;

/**
 * SHA-256 hex digest of the production eRPC configuration identity for a
 * checkout root (image pin + production mount file bytes, in owner order).
 */
export function computeErpcConfigIdentity(repoRoot: string): string {
  const hash = createHash("sha256");
  hash.update(`image:${erpcImageRef()}\n`);
  for (const rel of ERPC_PRODUCTION_CONFIG_MOUNT_PATHS) {
    const bytes = readFileSync(join(repoRoot, rel));
    hash.update(`file:${rel}\n`);
    hash.update(bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}
