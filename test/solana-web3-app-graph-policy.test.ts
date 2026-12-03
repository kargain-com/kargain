/**
 * S8-2 — @solana/web3.js banned from the app graph (app|components|hooks|lib).
 * Literal `import()` is a static edge (ts.preProcessFile). The only opaque
 * door is the declared edge turbo-client → lib/storage/turbo-http.ts (choke-point
 * turbo-transport); any other product edge into the adapter is red.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  assertCleanProductScan,
  scanProductSources,
  traceStaticReachabilityToPackages,
  type ReachabilityStopEdge,
} from "./policy-scan-helpers.ts";

const SOLANA_SDK_IMPORT =
  /from\s*["']@solana\/(?:web3\.js|spl-token)["']|require\s*\(\s*["']@solana\/(?:web3\.js|spl-token)["']\s*\)/;


const BANNED = ["@solana/web3.js", "@solana/spl-token"] as const;

function solanaSdkTextPredicate(rel: string, source: string): string | false {
  if (!SOLANA_SDK_IMPORT.test(source)) return false;
  return `direct @solana SDK import in app graph (${rel})`;
}

function plantAdapterGraph(
  root: string,
  importerRel: string,
  importerSource: string,
): void {
  fs.mkdirSync(path.join(root, path.dirname(importerRel)), { recursive: true });
  fs.mkdirSync(path.join(root, "lib/storage/turbo-http.ts"), { recursive: true });
  fs.writeFileSync(path.join(root, importerRel), importerSource);
  fs.writeFileSync(
    path.join(root, "lib/storage/turbo-http.ts"),
    'import { WebSolana } from "@solana/web3.js";\nexport const build = WebSolana;\n',
  );
}

describe("solana web3.js app-graph policy (S8-2)", () => {
  it("no product file statically reaches banned Solana SDKs past the product boundary", () => {
    const violations = traceStaticReachabilityToPackages(BANNED, {
      stopAtEdges: [],
    });
    assert.deepEqual(
      violations,
      [],
      violations.map((v) => `${v.path}: ${v.reason}`).join("\n"),
    );
  });

  it("constructed direct import is red under the legacy text scan", () => {
    const dirty = `import { Connection } from "@solana/web3.js";\n`;
    assert.equal(
      solanaSdkTextPredicate("lib/web3/invented-rpc.ts", dirty),
      "direct @solana SDK import in app graph (lib/web3/invented-rpc.ts)",
    );
  });

  it("transitive reachability is red even when the old text scan stays green", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-turbo-scan-"));
    plantAdapterGraph(
      root,
      "lib/helper.ts",
      'import { build } from "@/lib/storage/turbo-http.ts";\nexport const x = build;\n',
    );

    const oldScan = scanProductSources(solanaSdkTextPredicate, { rootDir: root });
    assertCleanProductScan(oldScan, { rootDir: root });

    const reachability = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
    });
    assert.equal(reachability.length, 1);
    assert.equal(reachability[0]?.path, "lib/helper.ts");
    assert.match(reachability[0]?.reason ?? "", /@turbo\/web-upload-solana/);
    assert.match(reachability[0]?.reason ?? "", /@solana\/web3\.js|@solana\/spl-token/);
  });

  it("constructed: literal import() is a static edge into the adapter", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-turbo-scan-"));
    plantAdapterGraph(
      root,
      "lib/helper.ts",
      'export async function load() { return import("@/lib/storage/turbo-http.ts"); }\n',
    );
    const reachability = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
    });
    assert.equal(reachability.length, 1);
    assert.equal(reachability[0]?.path, "lib/helper.ts");
    assert.match(reachability[0]?.reason ?? "", /adapters\/turbo-solana/);
  });

  it("constructed: declared turbo-client → adapter edge is opaque", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-turbo-door-"));
    plantAdapterGraph(
      root,
      "lib/storage/storage-upload.ts",
      'export async function load() { return import("@/lib/storage/turbo-http.ts"); }\n',
    );
    const reachability = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
      stopAtEdges: [],
    });
    assert.deepEqual(reachability, []);
  });

  it("constructed: components import of the adapter is red", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-turbo-leak-"));
    plantAdapterGraph(
      root,
      "components/x.tsx",
      'export async function load() { return import("@/lib/storage/turbo-http.ts"); }\n',
    );

    const hits = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
      stopAtEdges: [],
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, "components/x.tsx");
    assert.match(hits[0]?.reason ?? "", /adapters\/turbo-solana|@solana/);
  });
});
