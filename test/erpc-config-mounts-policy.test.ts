/**
 * Policy: eRPC container mounts are owned once (erpc-config-mounts.ts) and
 * equal the static-import closure of the evidence TypeScript configs plus the
 * production entry.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ERPC_CONFIG_CONTAINER_ROOT,
  ERPC_CONFIG_MOUNT_PATHS,
  ERPC_PRODUCTION_CONFIG_MOUNT_PATHS,
  erpcConfigContainerPath,
} from "../lib/architecture/erpc-config-mounts.ts";
import { extractStaticImportSpecifiers } from "../scripts/lib/static-import-specifiers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE_COMPOSE = path.join(
  ROOT,
  "scripts/erpc-adr-evidence/docker-compose.yml",
);
const PRODUCTION_COMPOSE = path.join(ROOT, "docker-compose.yml");

function erpcServiceBlock(compose: string): string {
  const erpcIdx = compose.indexOf("\n  erpc:");
  assert.ok(erpcIdx >= 0, "erpc service present");
  const erpcBlock = compose.slice(erpcIdx);
  // Skip the `erpc:` header line, then cut at the next top-level service.
  const afterHeader = erpcBlock.slice(1);
  const nextSvc = afterHeader.search(/\n  [a-z0-9][\w-]*:/);
  if (nextSvc >= 0) {
    return erpcBlock.slice(0, nextSvc + 1);
  }
  return erpcBlock.split("\nnetworks:")[0]!.split("\nvolumes:")[0]!;
}

function resolveLocalImport(
  fromRepoRel: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const fromAbs = path.join(ROOT, fromRepoRel);
  let resolved = path.normalize(
    path.join(path.dirname(fromAbs), specifier),
  );
  if (!resolved.endsWith(".ts") && !resolved.endsWith(".js")) {
    if (existsSync(`${resolved}.ts`)) resolved = `${resolved}.ts`;
    else if (existsSync(`${resolved}.js`)) resolved = `${resolved}.js`;
  }
  const rel = path.relative(ROOT, resolved).split(path.sep).join("/");
  if (rel.startsWith("..")) return null;
  return rel;
}

/**
 * Static-import closure of every evidence profile entry and the production
 * entry, as repo-relative paths.
 */
function erpcConfigImportClosure(): Set<string> {
  const entries = ERPC_CONFIG_MOUNT_PATHS.filter(
    (p) =>
      (p.startsWith("scripts/erpc-adr-evidence/config/") &&
        !p.endsWith("/harness-tables.ts")) ||
      p === "scripts/erpc/config/production.ts",
  );
  const seen = new Set<string>();
  const queue: string[] = [...entries];
  while (queue.length > 0) {
    const rel = queue.pop()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(ROOT, rel);
    if (!existsSync(abs)) {
      throw new Error(`mount closure missing file: ${rel}`);
    }
    const src = readFileSync(abs, "utf8");
    for (const spec of extractStaticImportSpecifiers(src)) {
      const next = resolveLocalImport(rel, spec);
      if (next) queue.push(next);
    }
  }
  return seen;
}

describe("eRPC config mounts policy (ADR 0022 §h)", () => {
  it("every owned mount path exists and is under /work in the container", () => {
    assert.equal(ERPC_CONFIG_CONTAINER_ROOT, "/work");
    for (const rel of ERPC_CONFIG_MOUNT_PATHS) {
      assert.ok(existsSync(path.join(ROOT, rel)), `missing ${rel}`);
      assert.equal(
        erpcConfigContainerPath(rel),
        `/work/${rel}`,
      );
    }
  });

  it("mount owner equals evidence + production static-import closure", () => {
    const closure = erpcConfigImportClosure();
    const owned = new Set<string>(ERPC_CONFIG_MOUNT_PATHS);
    assert.deepEqual(
      [...owned].sort(),
      [...closure].sort(),
      `mount owner drift: owned=${[...owned].sort().join(",")} closure=${[...closure].sort().join(",")}`,
    );
  });

  it("evidence compose mounts exactly the owner list on the erpc service; never the repo root", () => {
    const compose = readFileSync(EVIDENCE_COMPOSE, "utf8");
    const block = erpcServiceBlock(compose);

    assert.doesNotMatch(block, /\.\.\/\.\.:\/work/);
    assert.doesNotMatch(block, /:\/work:ro\s*$/m);

    for (const rel of ERPC_CONFIG_MOUNT_PATHS) {
      const container = `/work/${rel}`;
      assert.ok(
        block.includes(container),
        `compose erpc service missing mount for ${rel}`,
      );
      assert.match(
        block,
        new RegExp(`${container.replace(/\./g, "\\.")}:ro`),
        `${rel} must be read-only`,
      );
    }

    // No extra bind mounts under /work on erpc beyond the owner list.
    const workMounts = [...block.matchAll(/:(\/work\/[^:\s]+):ro/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      workMounts.sort(),
      ERPC_CONFIG_MOUNT_PATHS.map((p) => `/work/${p}`).sort(),
      "erpc /work mounts must equal ERPC_CONFIG_MOUNT_PATHS",
    );
  });

  it("production compose mounts exactly the production closure; never repo root; no host publish", () => {
    const compose = readFileSync(PRODUCTION_COMPOSE, "utf8");
    const block = erpcServiceBlock(compose);

    assert.doesNotMatch(block, /\.:\/work/);
    assert.doesNotMatch(block, /ports:/);
    assert.match(compose, /depends_on:[\s\S]*erpc:/);

    for (const rel of ERPC_PRODUCTION_CONFIG_MOUNT_PATHS) {
      const container = `/work/${rel}`;
      assert.ok(
        block.includes(container),
        `production erpc missing mount for ${rel}`,
      );
      assert.match(
        block,
        new RegExp(`${container.replace(/\./g, "\\.")}:ro`),
        `${rel} must be read-only`,
      );
    }

    const workMounts = [...block.matchAll(/:(\/work\/[^:\s]+):ro/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      workMounts.sort(),
      ERPC_PRODUCTION_CONFIG_MOUNT_PATHS.map((p) => `/work/${p}`).sort(),
      "production erpc /work mounts must equal ERPC_PRODUCTION_CONFIG_MOUNT_PATHS",
    );

    for (const rel of ERPC_CONFIG_MOUNT_PATHS) {
      if (
        (ERPC_PRODUCTION_CONFIG_MOUNT_PATHS as readonly string[]).includes(rel)
      ) {
        continue;
      }
      assert.ok(
        !block.includes(`/work/${rel}`),
        `production must not mount harness path ${rel}`,
      );
    }
  });

  it("production mount list is a subset of the full mount owner", () => {
    const owned = new Set<string>(ERPC_CONFIG_MOUNT_PATHS);
    for (const rel of ERPC_PRODUCTION_CONFIG_MOUNT_PATHS) {
      assert.ok(owned.has(rel), `${rel} must be in ERPC_CONFIG_MOUNT_PATHS`);
    }
  });

  it("writer-transport owner has no imports (eRPC loads one data file from lib/)", () => {
    const src = readFileSync(
      path.join(ROOT, "lib/architecture/erpc-writer-transport.ts"),
      "utf8",
    );
    const specs = extractStaticImportSpecifiers(src);
    assert.deepEqual(specs, [], `owner must import nothing; got ${specs}`);
  });
});
