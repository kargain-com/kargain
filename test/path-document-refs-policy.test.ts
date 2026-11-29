/**
 * Path / document reference policy (issue #23 Task 3).
 * Live tree green; planted defects red on a synthetic tree with a synthetic
 * documents root and synthetic generated-output roots — this file holds no
 * literal the live scan would flag.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GENERATED_OUTPUT_ROOTS,
  LOCAL_OUTPUT_DIRECTORIES,
  generatedOutputRootDefects,
} from "../lib/architecture/generated-output-roots.ts";
import { ignoreEntries } from "../lib/architecture/local-docker.ts";
import {
  ignoreMatcherFromEntries,
  scanTree,
  type PathDocumentScanContext,
} from "../lib/architecture/path-document-refs.ts";
import { listTrackedFiles } from "./policy-content-search.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function liveContext(): {
  ctx: PathDocumentScanContext;
  files: Map<string, string>;
} {
  const trackedList = listTrackedFiles(ROOT);
  const tracked = new Set(trackedList);
  const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
  const isIgnored = ignoreMatcherFromEntries(ignoreEntries(gitignore));
  const ctx: PathDocumentScanContext = {
    trackedFiles: tracked,
    isIgnored,
    generatedRoots: GENERATED_OUTPUT_ROOTS,
    documentsRoot: "docs/",
  };
  const files = new Map<string, string>();
  for (const rel of trackedList) {
    // Skip binary-ish extensions.
    if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|wasm|bin)$/i.test(rel)) {
      continue;
    }
    const abs = path.join(ROOT, rel);
    try {
      files.set(rel, fs.readFileSync(abs, "utf8"));
    } catch {
      // Unreadable tracked file — skip.
    }
  }
  return { ctx, files };
}

describe("path-document-refs policy", () => {
  it("generated-output roots are gitignored and outside the documents root", () => {
    const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    assert.deepEqual(
      generatedOutputRootDefects({
        gitignoreEntries: ignoreEntries(gitignore),
      }),
      [],
    );
    assert.deepEqual(LOCAL_OUTPUT_DIRECTORIES, [
      ".ponder/",
      ".ponder-deploy/",
      ".vincent-commons/",
    ]);
  });

  it("live tree is green under the three rules", () => {
    const { ctx, files } = liveContext();
    const defects = scanTree(files, ctx);
    assert.deepEqual(
      defects,
      [],
      defects.length
        ? `path-document defects:\n${defects
            .map((d) => `R${d.rule} ${d.file}: ${d.detail}`)
            .join("\n")}`
        : undefined,
    );
  });

  it("constructed: broken Markdown link is red then green", () => {
    const tracked = new Set(["notes/readme.md", "notes/ok.md"]);
    const ctx: PathDocumentScanContext = {
      trackedFiles: tracked,
      isIgnored: () => false,
      generatedRoots: [],
      documentsRoot: "notes/",
    };
    const planted = new Map([
      ["notes/readme.md", "See [missing](./gone.md) and [ok](./ok.md).\n"],
    ]);
    const red = scanTree(planted, ctx);
    assert.ok(
      red.some((d) => d.rule === 1 && d.detail.includes("gone.md")),
      `expected rule 1 red; got ${JSON.stringify(red)}`,
    );
    const fixed = new Map([
      ["notes/readme.md", "See [ok](./ok.md).\n"],
    ]);
    assert.deepEqual(scanTree(fixed, ctx), []);
  });

  it("constructed: untracked path under documents root is red", () => {
    const tracked = new Set(["notes/readme.md"]);
    const ctx: PathDocumentScanContext = {
      trackedFiles: tracked,
      isIgnored: () => false,
      generatedRoots: [],
      documentsRoot: "notes/",
    };
    const planted = new Map([
      ["lib/example.ts", '/** See notes/missing.md for context. */\n'],
    ]);
    const red = scanTree(planted, ctx);
    assert.ok(
      red.some(
        (d) =>
          d.rule === 2 && d.detail.includes("untracked documents path"),
      ),
      `expected rule 2 untracked; got ${JSON.stringify(red)}`,
    );
  });

  it("constructed: documents-root glob matching nothing is red", () => {
    const tracked = new Set(["notes/readme.md"]);
    const ctx: PathDocumentScanContext = {
      trackedFiles: tracked,
      isIgnored: () => false,
      generatedRoots: [],
      documentsRoot: "notes/",
    };
    const planted = new Map([
      ["lib/example.ts", "Globs: notes/archive/missing-*.json\n"],
    ]);
    const red = scanTree(planted, ctx);
    assert.ok(
      red.some((d) => d.rule === 2 && d.detail.includes("glob matches nothing")),
      `expected rule 2 empty glob; got ${JSON.stringify(red)}`,
    );
  });

  it("constructed: ignored literal under undeclared root is red then green", () => {
    const tracked = new Set(["lib/example.ts"]);
    const roots = [
      {
        root: "build-out/",
        producingCommand: "make",
      },
    ];
    const isIgnored = ignoreMatcherFromEntries([
      "build-out/",
      "scratch-cache/",
    ]);
    const ctx: PathDocumentScanContext = {
      trackedFiles: tracked,
      isIgnored,
      generatedRoots: roots,
      documentsRoot: "notes/",
    };
    const planted = new Map([
      ["lib/example.ts", 'const p = "scratch-cache/tmp";\n'],
    ]);
    const red = scanTree(planted, ctx);
    assert.ok(
      red.some(
        (d) =>
          d.rule === 3 && d.detail.includes("undeclared root"),
      ),
      `expected rule 3 undeclared; got ${JSON.stringify(red)}`,
    );
    const fixed = new Map([
      ["lib/example.ts", 'const p = "build-out/tmp";\n'],
    ]);
    assert.deepEqual(scanTree(fixed, ctx), []);
  });
});
