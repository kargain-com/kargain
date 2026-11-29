/**
 * Path / document reference scanners for contributor hygiene (issue #23).
 *
 * Three rules, each with a scope a scanner can decide:
 * 1. Markdown relative links resolve to tracked files or directories.
 * 2. Paths under the documents root resolve (or globs match ≥1 tracked file).
 * 3. TS/JS string literals matched by .gitignore lie under a declared
 *    generated-output root.
 *
 * Pure functions of contents + tracked set + ignore matcher + roots +
 * documents root. Negative controls use a synthetic tree so the policy file
 * holds no live-scan defect literals.
 */

import path from "node:path";
import ts from "typescript";

import {
  GENERATED_OUTPUT_ROOTS,
  pathUnderGeneratedRoot,
  type GeneratedOutputRoot,
} from "./generated-output-roots";

export type PathDocumentScanContext = {
  /** Repository-relative tracked file paths (posix). */
  trackedFiles: ReadonlySet<string>;
  /** Whether a repository-relative path is ignored (gitignore). */
  isIgnored: (repoRelPath: string) => boolean;
  /** Generated-output roots under test (live: GENERATED_OUTPUT_ROOTS). */
  generatedRoots: readonly GeneratedOutputRoot[];
  /** Documents root prefix, normally `docs/`. */
  documentsRoot: string;
};

export type PathDocumentDefect = {
  rule: 1 | 2 | 3;
  file: string;
  detail: string;
};

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function isTrackedOrDir(
  tracked: ReadonlySet<string>,
  repoRel: string,
): boolean {
  const n = toPosix(repoRel).replace(/^\.\//, "");
  if (n === "" || n === ".") return true;
  if (tracked.has(n)) return true;
  const prefix = n.endsWith("/") ? n : `${n}/`;
  for (const t of tracked) {
    if (t.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Extract Markdown link targets that are relative paths (not URL, not `#` alone).
 * Parenthesis-aware: targets may contain `(` / `)` (e.g. `app/(identity)/…`).
 */
export function extractMarkdownLinkTargets(
  source: string,
): Array<{ target: string; index: number }> {
  const out: Array<{ target: string; index: number }> = [];
  let i = 0;
  while (i < source.length) {
    const open = source.indexOf("](", i);
    if (open < 0) break;
    // Ensure a `[` precedes this `](` (simple link, not image-only edge cases).
    const lb = source.lastIndexOf("[", open);
    if (lb < 0 || source.slice(lb, open).includes("]")) {
      i = open + 2;
      continue;
    }
    let j = open + 2;
    let depth = 1;
    while (j < source.length && depth > 0) {
      const c = source[j]!;
      if (c === "(") depth++;
      else if (c === ")") depth--;
      if (depth === 0) break;
      j++;
    }
    if (depth !== 0) {
      i = open + 2;
      continue;
    }
    let raw = source.slice(open + 2, j).trim();
    // Optional angle brackets / title.
    const angled = /^<([^>]+)>/.exec(raw);
    if (angled) raw = angled[1]!;
    else {
      const titled = /^([^\s]+)(?:\s+["'].*)?$/.exec(raw);
      if (titled) raw = titled[1]!;
    }
    out.push({ target: raw, index: open + 2 });
    i = j + 1;
  }
  return out;
}

function isExternalOrAnchor(target: string): boolean {
  if (target.startsWith("#")) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return true;
  if (target.startsWith("//")) return true;
  return false;
}

/** Rule 1: relative Markdown links must resolve to tracked files/dirs. */
export function scanMarkdownLinks(
  file: string,
  source: string,
  ctx: PathDocumentScanContext,
): PathDocumentDefect[] {
  if (!file.endsWith(".md")) return [];
  const defects: PathDocumentDefect[] = [];
  const dir = toPosix(path.posix.dirname(file));
  for (const { target } of extractMarkdownLinkTargets(source)) {
    if (isExternalOrAnchor(target)) continue;
    const pathPart = target.split("#", 1)[0]!;
    if (!pathPart) continue;
    const resolved = toPosix(
      path.posix.normalize(
        dir === "." ? pathPart : path.posix.join(dir, pathPart),
      ),
    );
    if (resolved.startsWith("../") || resolved === "..") {
      defects.push({
        rule: 1,
        file,
        detail: `broken link ${target} → ${resolved}`,
      });
      continue;
    }
    if (!isTrackedOrDir(ctx.trackedFiles, resolved)) {
      defects.push({
        rule: 1,
        file,
        detail: `broken link ${target} → ${resolved}`,
      });
    }
  }
  return defects;
}

const DOCS_PATH_RE = /(?<![\w./-])(docs\/[^\s`'")\]|>]+)/g;

function stripTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:!?]+$/u, "");
}

/** Drop Markdown anchors and prose line citations (`file.md:12`, `file.md:12:DROP`). */
function stripPathAnnotations(token: string): string {
  const noAnchor = token.split("#", 1)[0]!;
  // `path:12`, `path:12–19`, `path:250:DROP`, `path:53:**Physical…`
  const lineCite = /^(.+?):(\d+)(?:[–-]\d+)?(?::.*)?$/u.exec(noAnchor);
  if (lineCite) return lineCite[1]!;
  return noAnchor;
}

function isGlobPath(p: string): boolean {
  return /[*?[]/.test(p);
}

function globMatchesTracked(
  tracked: ReadonlySet<string>,
  pattern: string,
): boolean {
  const re = docsGlobToRegExp(pattern);
  for (const t of tracked) {
    if (re.test(t)) return true;
  }
  return false;
}

function docsGlobToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (c === "?") {
      out += "[^/]";
      continue;
    }
    if ("+.^${}()|[]\\".includes(c)) out += `\\${c}`;
    else out += c;
  }
  out += "$";
  return new RegExp(out);
}

/**
 * Rule 2: in tracked text files, paths under the documents root resolve; globs
 * under that root match at least one tracked file. Caller skips .gitignore /
 * .dockerignore.
 */
export function scanDocumentsRootRefs(
  file: string,
  source: string,
  ctx: PathDocumentScanContext,
): PathDocumentDefect[] {
  const defects: PathDocumentDefect[] = [];
  const root = ctx.documentsRoot.replace(/\/$/, "");
  const re = new RegExp(
    `(?<![\\w./-])(${escapeRegExp(root)}\\/[^\\s\`'")\\]|>]+)`,
    "g",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const raw = stripTrailingPunctuation(m[1]!);
    const token = stripPathAnnotations(raw);
    if (!token || token === root || token === `${root}/`) continue;
    if (isGlobPath(token)) {
      if (!globMatchesTracked(ctx.trackedFiles, token)) {
        defects.push({
          rule: 2,
          file,
          detail: `docs glob matches nothing: ${token}`,
        });
      }
      continue;
    }
    if (!isTrackedOrDir(ctx.trackedFiles, token)) {
      defects.push({
        rule: 2,
        file,
        detail: `untracked documents path: ${token}`,
      });
    }
  }
  return defects;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Collect string literals from TS/JS source (comments excluded by the AST). */
export function collectStringLiterals(
  fileName: string,
  source: string,
): string[] {
  const kind = fileName.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : fileName.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : fileName.endsWith(".js") || fileName.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Rule 3: ignored path string literals must lie under a declared generated root.
 * Only considers literals that look like repository paths.
 */
export function scanGeneratedOutputLiterals(
  file: string,
  source: string,
  ctx: PathDocumentScanContext,
): PathDocumentDefect[] {
  if (!/\.(?:[cm]?[jt]sx?|mjs)$/.test(file)) return [];
  const defects: PathDocumentDefect[] = [];
  for (const lit of collectStringLiterals(file, source)) {
    const n = toPosix(lit).replace(/^\.\//, "");
    if (!looksLikeRepoRelativePath(n)) continue;
    // Tracked paths are not "matched by .gitignore" for this rule.
    if (isTrackedOrDir(ctx.trackedFiles, n)) continue;
    if (!ctx.isIgnored(n)) continue;
    if (!pathUnderGeneratedRoot(n, ctx.generatedRoots)) {
      defects.push({
        rule: 3,
        file,
        detail: `ignored literal under undeclared root: ${JSON.stringify(lit)}`,
      });
    }
  }
  return defects;
}

function looksLikeRepoRelativePath(s: string): boolean {
  if (s.length < 2) return false;
  if (s.includes("\n") || s.includes("\0")) return false;
  // Absolute FS paths and home paths are out of scope.
  if (s.startsWith("/") || s.startsWith("~/")) return false;
  // Ignore-pattern syntax (globs) is not a path name.
  if (isGlobPath(s)) return false;
  if (s.includes("/") || s.endsWith("/")) return true;
  return false;
}

const SKIP_RULE2_FILES = new Set([".gitignore", ".dockerignore"]);

export function scanFile(
  file: string,
  source: string,
  ctx: PathDocumentScanContext,
): PathDocumentDefect[] {
  const defects: PathDocumentDefect[] = [];
  defects.push(...scanMarkdownLinks(file, source, ctx));
  if (!SKIP_RULE2_FILES.has(file) && !file.endsWith("/.gitignore")) {
    defects.push(...scanDocumentsRootRefs(file, source, ctx));
  }
  defects.push(...scanGeneratedOutputLiterals(file, source, ctx));
  return defects;
}

export function scanTree(
  files: ReadonlyMap<string, string>,
  ctx: PathDocumentScanContext,
): PathDocumentDefect[] {
  const defects: PathDocumentDefect[] = [];
  for (const [file, source] of [...files.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    defects.push(...scanFile(file, source, ctx));
  }
  return defects;
}

/**
 * Build an ignore matcher from .gitignore-style entries (supports `!` negation).
 * Last matching pattern wins.
 */
export function ignoreMatcherFromEntries(
  entries: readonly string[],
): (repoRelPath: string) => boolean {
  const patterns = entries
    .map((e) => e.trim())
    .filter((e) => e.length > 0 && !e.startsWith("#"));
  return (repoRelPath: string): boolean => {
    const n = toPosix(repoRelPath).replace(/^\.\//, "");
    let ignored = false;
    for (const raw of patterns) {
      const negated = raw.startsWith("!");
      const pat = (negated ? raw.slice(1) : raw).replace(/^\//, "");
      if (!patternMatchesPath(pat, n)) continue;
      ignored = !negated;
    }
    return ignored;
  };
}

function patternMatchesPath(pat: string, n: string): boolean {
  if (pat.endsWith("/")) {
    const dir = pat.slice(0, -1);
    return n === dir || n.startsWith(`${dir}/`);
  }
  if (pat.includes("*")) {
    const re = docsGlobToRegExp(pat.includes("/") ? pat : `**/${pat}`);
    return re.test(n);
  }
  return n === pat || n.startsWith(`${pat}/`);
}

export function liveGeneratedRoots(): readonly GeneratedOutputRoot[] {
  return GENERATED_OUTPUT_ROOTS;
}

/** Re-export for policy tests that plant defects without importing docs/. */
export { DOCS_PATH_RE };
