/**
 * Sole owner of generated-output roots under the repository.
 * Each root is matched by `.gitignore` (via git) and never lies under
 * `DOCUMENTS_ROOT`. `LOCAL_OUTPUT_DIRECTORIES` (script-write subset) is derived
 * from this list — never a second independent declaration.
 */

import { spawnSync } from "node:child_process";

/** Sole documents-root owner for path/document reference policy. */
export const DOCUMENTS_ROOT = "docs/" as const;

export type GeneratedOutputRoot = {
  /** Repository-relative root or gitignore-shaped glob for generated output. */
  root: string;
  /** Command or script that produces the output. */
  producingCommand: string;
  /**
   * When true, scripts write this directory under the repo root
   * (AGENTS.md local-Docker rule / ignoreSyncDefects).
   */
  scriptWrite?: boolean;
};

/**
 * Floor measured on the tree for issue #23; extend by reading when a new
 * generated root appears in TypeScript string literals. `deployments/` itself
 * is tracked (`.gitkeep`); only the gitignored manifest forms are declared.
 */
export const GENERATED_OUTPUT_ROOTS: readonly GeneratedOutputRoot[] = [
  { root: "node_modules/", producingCommand: "pnpm install" },
  {
    root: "svm/lab/node_modules/",
    producingCommand: "pnpm install:svm-lab",
  },
  { root: "artifacts/", producingCommand: "pnpm compile" },
  { root: "cache/", producingCommand: "pnpm compile" },
  { root: ".next/", producingCommand: "pnpm build" },
  {
    root: "deployments/*.json",
    producingCommand: "pnpm deploy:local / nuclear deploy scripts",
  },
  {
    root: "deployments/*.build-info.json",
    producingCommand: "pnpm deploy:local / nuclear deploy scripts",
  },
  {
    root: "deployments/*.artifacts/",
    producingCommand: "pnpm deploy:local / nuclear deploy scripts",
  },
  {
    root: "svm/target/",
    producingCommand: "cargo build (svm workspace)",
  },
  {
    root: ".ponder/",
    producingCommand: "ponder local PGlite (scripts/lib/ponder-env.ts)",
    scriptWrite: true,
  },
  {
    root: ".ponder-deploy/",
    producingCommand: "scripts/ponder-deploy.sh",
    scriptWrite: true,
  },
  {
    root: ".vincent-commons/",
    producingCommand: "pnpm vincent:derive / vincent:assemble",
    scriptWrite: true,
  },
];

/** Script-write subset — sole derived owner for local-docker ignore sync. */
export const LOCAL_OUTPUT_DIRECTORIES: readonly string[] =
  GENERATED_OUTPUT_ROOTS.filter((r) => r.scriptWrite === true).map(
    (r) => r.root,
  );

/** Probe path that should be ignored if `root` is covered by `.gitignore`. */
export function probePathForGeneratedRoot(root: string): string {
  if (root.includes("*")) {
    // deployments/*.json → deployments/probe.json
    // deployments/*.artifacts/ → deployments/probe.artifacts/x
    if (root.endsWith("/")) {
      return root.replace(/\*/g, "probe") + "x";
    }
    return root.replace(/\*/g, "probe");
  }
  if (root.endsWith("/")) return `${root}x`;
  return root;
}

/**
 * Git-owner precondition: non-empty, repository-relative, does not leave the
 * repository. Candidate filters (`@`, `://`, quotes, …) live only in
 * `looksLikeRepoRelativePath` — callers must pass paths that rule admits.
 * Throws naming the path; never answers "not ignored" for refused input.
 */
function requireRepoRelativePath(p: string): string {
  const n = p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (n.length === 0 || n === ".") {
    throw new Error(`git ignore path refused (empty): ${JSON.stringify(p)}`);
  }
  if (n.startsWith("/") || n.startsWith("~/")) {
    throw new Error(
      `git ignore path refused (not repository-relative): ${JSON.stringify(p)}`,
    );
  }
  if (
    n === ".." ||
    n.startsWith("../") ||
    n.includes("/../") ||
    n.endsWith("/..")
  ) {
    throw new Error(
      `git ignore path refused (leaves repository): ${JSON.stringify(p)}`,
    );
  }
  return n;
}

/**
 * Batched `git check-ignore --no-index --stdin`. Returns the set of paths
 * git reports as ignored. Empty input → empty set. Every path must satisfy
 * the repository-relative precondition (else throw). Exit status must be 0
 * (some ignored) or 1 (none); any other status or spawn failure throws.
 */
export function gitCheckIgnoredPaths(
  cwd: string,
  paths: readonly string[],
): Set<string> {
  if (paths.length === 0) return new Set();
  const normalized = [
    ...new Set(paths.map((p) => requireRepoRelativePath(p))),
  ];
  const out = new Set<string>();
  const CHUNK = 200;
  for (let i = 0; i < normalized.length; i += CHUNK) {
    const chunk = normalized.slice(i, i + CHUNK);
    const result = spawnSync(
      "git",
      ["check-ignore", "--no-index", "--stdin"],
      {
        cwd,
        input: `${chunk.join("\n")}\n`,
        encoding: "utf8",
      },
    );
    if (result.error) {
      throw new Error(
        `git check-ignore failed in ${cwd} for [${chunk.join(", ")}]: ${result.error.message}`,
      );
    }
    // Exit 0 = some ignored; 1 = none ignored.
    if (result.status !== 0 && result.status !== 1) {
      const detail = (result.stderr ?? "").trim() || `status ${result.status}`;
      throw new Error(
        `git check-ignore failed in ${cwd} for [${chunk.join(", ")}]: ${detail}`,
      );
    }
    for (const line of (result.stdout ?? "").split("\n")) {
      const t = line.trim();
      if (t.length > 0) out.add(t);
    }
  }
  return out;
}

/** Live ignore predicate backed by git (caches; prefers batched warm-up). */
export function gitIgnorePredicate(
  cwd: string,
  warmPaths: readonly string[] = [],
): (repoRelPath: string) => boolean {
  const cache = new Map<string, boolean>();
  if (warmPaths.length > 0) {
    const ignored = gitCheckIgnoredPaths(cwd, warmPaths);
    for (const p of warmPaths) {
      const n = requireRepoRelativePath(p);
      cache.set(n, ignored.has(n));
    }
  }
  return (repoRelPath: string): boolean => {
    const n = requireRepoRelativePath(repoRelPath);
    const hit = cache.get(n);
    if (hit != null) return hit;
    const ignored = gitCheckIgnoredPaths(cwd, [n]).has(n);
    cache.set(n, ignored);
    return ignored;
  };
}

export function generatedOutputRootDefects(args: {
  roots?: readonly GeneratedOutputRoot[];
  cwd: string;
  documentsRoot?: string;
  isIgnored?: (repoRelPath: string) => boolean;
}): string[] {
  const roots = args.roots ?? GENERATED_OUTPUT_ROOTS;
  const docsRoot = args.documentsRoot ?? DOCUMENTS_ROOT;
  const isIgnored = args.isIgnored ?? gitIgnorePredicate(args.cwd);
  const defects: string[] = [];
  for (const { root } of roots) {
    if (root === docsRoot || root.startsWith(docsRoot)) {
      defects.push(`generated-output root ${root} lies under ${docsRoot}`);
      continue;
    }
    const probe = probePathForGeneratedRoot(root);
    if (!isIgnored(probe)) {
      defects.push(
        `generated-output root ${root} not matched by .gitignore (probe ${probe})`,
      );
    }
  }
  return defects.sort();
}

/** Whether a path string falls under a declared generated-output root. */
export function pathUnderGeneratedRoot(
  pathLiteral: string,
  roots: readonly GeneratedOutputRoot[] = GENERATED_OUTPUT_ROOTS,
): boolean {
  const n = pathLiteral.replace(/^\.\//, "").replace(/\\/g, "/");
  for (const { root } of roots) {
    if (rootIncludesPath(root, n)) return true;
  }
  return false;
}

function rootIncludesPath(root: string, n: string): boolean {
  if (!root.includes("*")) {
    // Declared roots are repository paths produced by their command
    // (`pnpm compile` writes the root `artifacts/`). Match by prefix from
    // the repository root only — never as a segment at arbitrary depth.
    const r = root.replace(/\/$/, "");
    return n === r || n === root || n.startsWith(`${r}/`) || n.startsWith(root);
  }
  // Glob root: convert to regex anchored at start.
  let out = "^";
  for (let i = 0; i < root.length; i++) {
    const c = root[i]!;
    if (c === "*") {
      out += "[^/]*";
      continue;
    }
    if ("+.?^${}()|[]\\".includes(c)) out += `\\${c}`;
    else out += c;
  }
  if (root.endsWith("/")) out += ".*";
  else out += "$";
  return new RegExp(out).test(n);
}
