/**
 * S8-2 — @solana/web3.js / @solana/spl-token banned from the app graph
 * (app|components|hooks|lib). Literal `import()` is a static edge
 * (ts.preProcessFile). turbo-http is pure fetch — there is no opaque door into
 * a banned SDK; any product reachability to those packages is red.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  scanProductSources,
  traceStaticReachabilityToPackages,
} from "./policy-scan-helpers.ts";

const SOLANA_SDK_IMPORT =
  /from\s*["']@solana\/(?:web3\.js|spl-token)["']|require\s*\(\s*["']@solana\/(?:web3\.js|spl-token)["']\s*\)/;

const BANNED = ["@solana/web3.js", "@solana/spl-token"] as const;

function solanaSdkTextPredicate(rel: string, source: string): string | false {
  if (!SOLANA_SDK_IMPORT.test(source)) return false;
  return `direct @solana SDK import in app graph (${rel})`;
}

function plantFile(root: string, rel: string, source: string): void {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), source);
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

  it("transitive reachability is red even when the importer's text scan stays green", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-solana-scan-"));
    const helperSource =
      'import { c } from "@/lib/leaky.ts";\nexport const x = c;\n';
    plantFile(
      root,
      "lib/leaky.ts",
      'import { Connection } from "@solana/web3.js";\nexport const c = Connection;\n',
    );
    plantFile(root, "lib/helper.ts", helperSource);

    // The importer itself has no banned import text — only reachability sees it.
    assert.equal(
      solanaSdkTextPredicate("lib/helper.ts", helperSource),
      false,
    );

    const reachability = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
    });
    assert.ok(
      reachability.some((v) => v.path === "lib/helper.ts"),
      reachability.map((v) => `${v.path}: ${v.reason}`).join("\n"),
    );
    assert.match(
      reachability.find((v) => v.path === "lib/helper.ts")?.reason ?? "",
      /@solana\/web3\.js|@solana\/spl-token/,
    );
  });

  it("constructed: literal import() is a static edge into a banned package", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-solana-dyn-"));
    plantFile(
      root,
      "lib/helper.ts",
      'export async function load() { return import("@solana/web3.js"); }\n',
    );
    const reachability = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
    });
    assert.equal(reachability.length, 1);
    assert.equal(reachability[0]?.path, "lib/helper.ts");
    assert.match(reachability[0]?.reason ?? "", /@solana\/web3\.js/);
  });

  it("constructed: components import of @solana/web3.js is red", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-solana-leak-"));
    plantFile(
      root,
      "components/x.tsx",
      'import { Connection } from "@solana/web3.js";\nexport const c = Connection;\n',
    );

    const text = scanProductSources(solanaSdkTextPredicate, { rootDir: root });
    assert.ok(
      text.violations.some((v) => v.path === "components/x.tsx"),
      text.violations.map((v) => `${v.path}: ${v.reason}`).join("\n"),
    );

    const hits = traceStaticReachabilityToPackages(BANNED, {
      rootDir: root,
      stopAtEdges: [],
    });
    assert.ok(
      hits.some((v) => v.path === "components/x.tsx"),
      hits.map((v) => `${v.path}: ${v.reason}`).join("\n"),
    );
  });
});
