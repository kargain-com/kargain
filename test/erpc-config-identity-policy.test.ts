/**
 * Policy: eRPC configuration identity is owned once
 * (lib/architecture/erpc-config-identity.ts). Mount paths come only from
 * erpc-config-mounts; the pin comes only from erpc-pin.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeErpcConfigIdentity,
  ERPC_APPLIED_IDENTITY_RELATIVE_PATH,
} from "../lib/architecture/erpc-config-identity.ts";
import { ERPC_PRODUCTION_CONFIG_MOUNT_PATHS } from "../lib/architecture/erpc-config-mounts.ts";
import { erpcImageRef } from "../lib/architecture/erpc-pin.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "lib/architecture/erpc-config-identity.ts");

describe("eRPC configuration identity policy (ADR 0022 §h / #138)", () => {
  it("owner imports only erpc-config-mounts and erpc-pin", () => {
    const src = readFileSync(OWNER, "utf8");
    assert.match(src, /from ["']\.\/erpc-config-mounts["']/);
    assert.match(src, /from ["']\.\/erpc-pin["']/);
    assert.doesNotMatch(
      src,
      /ERPC_CONFIG_MOUNT_PATHS/,
      "must not hard-code a second mount list",
    );
  });

  it("digest is stable for the real checkout and includes the pin", () => {
    const a = computeErpcConfigIdentity(ROOT);
    const b = computeErpcConfigIdentity(ROOT);
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.match(erpcImageRef(), /@sha256:/);
    assert.equal(ERPC_PRODUCTION_CONFIG_MOUNT_PATHS.length, 3);
    assert.equal(
      ERPC_APPLIED_IDENTITY_RELATIVE_PATH,
      ".ponder-deploy/erpc-identity",
    );
  });

  it("planted: digest that ignores the pin differs from the owner", () => {
    const owner = computeErpcConfigIdentity(ROOT);
    const hash = createHash("sha256");
    for (const rel of ERPC_PRODUCTION_CONFIG_MOUNT_PATHS) {
      hash.update(`file:${rel}\n`);
      hash.update(readFileSync(path.join(ROOT, rel)));
      hash.update("\n");
    }
    const planted = hash.digest("hex");
    assert.notEqual(planted, owner, "identity must include the image pin");
  });

  it("planted: changing one production mount file changes the digest", () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "kargain-erpc-id-"));
    try {
      for (const rel of ERPC_PRODUCTION_CONFIG_MOUNT_PATHS) {
        const dest = path.join(scratch, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(path.join(ROOT, rel)));
      }
      const before = computeErpcConfigIdentity(scratch);
      const target = path.join(
        scratch,
        "lib/architecture/erpc-upstream-config.ts",
      );
      writeFileSync(target, `${readFileSync(target, "utf8")}\n// plant\n`);
      const after = computeErpcConfigIdentity(scratch);
      assert.notEqual(after, before);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
