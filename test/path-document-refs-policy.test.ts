/**
 * Path / document reference policy (issue #23 Task 3).
 * Live tree green; planted defects red on a synthetic tree with a synthetic
 * documents root and synthetic generated-output roots — this file holds no
 * literal the live scan would flag.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DOCUMENTS_ROOT,
  GENERATED_OUTPUT_ROOTS,
  generatedOutputRootDefects,
  gitCheckIgnoredPaths,
  gitIgnorePredicate,
  pathUnderGeneratedRoot,
} from "../lib/architecture/generated-output-roots.ts";
import {
  collectStringLiterals,
  looksLikeRepoRelativePath,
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
  const files = new Map<string, string>();
  for (const rel of trackedList) {
    if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|wasm|bin)$/i.test(rel)) {
      continue;
    }
    const abs = path.join(ROOT, rel);
    try {
      files.set(rel, fs.readFileSync(abs, "utf8"));
    } catch (err) {
      throw new Error(
        `unreadable tracked file ${rel}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  // Warm path-shaped literals that are not already under a declared root.
  const warm: string[] = [];
  for (const [file, source] of files) {
    if (!/\.(?:[cm]?[jt]sx?|mjs)$/.test(file)) continue;
    for (const lit of collectStringLiterals(file, source)) {
      const n = lit.replace(/^\.\//, "").replace(/\\/g, "/").trim();
      if (!looksLikeRepoRelativePath(n)) continue;
      if (pathUnderGeneratedRoot(n, GENERATED_OUTPUT_ROOTS)) continue;
      warm.push(n);
    }
  }
  const isIgnored = gitIgnorePredicate(ROOT, warm);
  const ctx: PathDocumentScanContext = {
    trackedFiles: tracked,
    isIgnored,
    generatedRoots: GENERATED_OUTPUT_ROOTS,
    documentsRoot: DOCUMENTS_ROOT,
  };
  return { ctx, files };
}

describe("path-document-refs policy", () => {
  it("generated-output roots are gitignored and outside the documents root", () => {
    assert.deepEqual(generatedOutputRootDefects({ cwd: ROOT }), []);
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
    const fixed = new Map([["notes/readme.md", "See [ok](./ok.md).\n"]]);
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
      ["lib/example.ts", "/** See notes/missing.md for context. */\n"],
    ]);
    const red = scanTree(planted, ctx);
    assert.ok(
      red.some(
        (d) => d.rule === 2 && d.detail.includes("untracked documents path"),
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

  it("constructed: git check-ignore outside a git repository throws", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-nongit-"));
    try {
      assert.throws(
        () => gitCheckIgnoredPaths(tmp, ["build-out/x"]),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("git check-ignore failed") &&
          err.message.includes(tmp),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("constructed: absolute path to gitIgnorePredicate throws", () => {
    const pred = gitIgnorePredicate(ROOT);
    assert.throws(
      () => pred("/absolute/path"),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("not repository-relative") &&
        err.message.includes("/absolute/path"),
    );
  });

  it("constructed: ignored literal under undeclared root is red then green (git-backed, nested)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-pathdoc-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmp });
      // Names the repo .gitignore does not ignore — plain literals only.
      fs.writeFileSync(
        path.join(tmp, ".gitignore"),
        "build-out/\nnested-ignored/\nscratch-cache/\n",
        "utf8",
      );
      const isIgnored = (p: string) => gitCheckIgnoredPaths(tmp, [p]).has(p);
      assert.equal(isIgnored("lib/nested-ignored/x"), true);
      assert.equal(isIgnored("scratch-cache/tmp"), true);
      assert.equal(isIgnored("build-out/tmp"), true);

      const roots = [{ root: "build-out/", producingCommand: "make" }];
      const ctx: PathDocumentScanContext = {
        trackedFiles: new Set(["lib/example.ts"]),
        isIgnored,
        generatedRoots: roots,
        documentsRoot: "notes/",
      };
      const planted = new Map([
        ["lib/example.ts", 'const p = "lib/nested-ignored/x";\n'],
      ]);
      const red = scanTree(planted, ctx);
      assert.ok(
        red.some((d) => d.rule === 3 && d.detail.includes("undeclared root")),
        `expected rule 3 undeclared nested; got ${JSON.stringify(red)}`,
      );
      const fixed = new Map([
        ["lib/example.ts", 'const p = "build-out/tmp";\n'],
      ]);
      assert.deepEqual(scanTree(fixed, ctx), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("constructed: nested path under unanchored ignore is red when only root prefix is declared", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kargain-pathdoc-depth-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmp });
      // Neutral name the repository .gitignore does not ignore — plain literal.
      fs.writeFileSync(path.join(tmp, ".gitignore"), "gen-out/\n", "utf8");
      const isIgnored = (p: string) => gitCheckIgnoredPaths(tmp, [p]).has(p);
      assert.equal(isIgnored("lib/gen-out/x"), true);
      assert.equal(
        pathUnderGeneratedRoot("lib/gen-out/x", [
          { root: "gen-out/", producingCommand: "make" },
        ]),
        false,
      );

      const ctx: PathDocumentScanContext = {
        trackedFiles: new Set(["lib/example.ts"]),
        isIgnored,
        generatedRoots: [{ root: "gen-out/", producingCommand: "make" }],
        documentsRoot: "notes/",
      };
      const planted = new Map([
        ["lib/example.ts", 'const p = "lib/gen-out/x";\n'],
      ]);
      const red = scanTree(planted, ctx);
      assert.ok(
        red.some((d) => d.rule === 3 && d.detail.includes("undeclared root")),
        `expected rule 3 for lib/gen-out/x; got ${JSON.stringify(red)}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
