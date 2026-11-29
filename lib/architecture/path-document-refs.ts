/**
 * Path / document reference scanners for contributor hygiene (issue #23).
 *
 * Three rules, each with a scope a scanner can decide:
 * 1. Markdown relative links resolve to tracked files or directories.
 * 2. Paths under the documents root resolve (or globs match ≥1 tracked file).
 * 3. TS/JS string literals matched by `.gitignore` lie under a declared
 *    generated-output root.
 *
 * Ignore semantics are owned by git (`git check-ignore --no-index`).
 */

import path from "node:path";
import ts from "typescript";

import {
  pathUnderGeneratedRoot,
  type GeneratedOutputRoot,
} from "./generated-output-roots";

export type PathDocumentScanContext = {
  /** Repository-relative tracked file paths (posix). */
  trackedFiles: ReadonlySet<string>;
  /** Whether a repository-relative path is ignored (gitignore / git). */
  isIgnored: (repoRelPath: string) => boolean;
  /** Generated-output roots under test (live: generated-output-roots owner). */
  generatedRoots: readonly GeneratedOutputRoot[];
  /** Documents root prefix (live: DOCUMENTS_ROOT from generated-output-roots). */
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

function stripTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:!?]+$/u, "");
}

/** Drop Markdown anchors and prose line citations (`file.md:12`, `file.md:12:DROP`). */
function stripPathAnnotations(token: string): string {
  const noAnchor = token.split("#", 1)[0]!;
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
    if (isTrackedOrDir(ctx.trackedFiles, n)) continue;
    // Declared generated roots are allowed even when ignored.
    if (pathUnderGeneratedRoot(n, ctx.generatedRoots)) continue;
    if (!ctx.isIgnored(n)) continue;
    defects.push({
      rule: 3,
      file,
      detail: `ignored literal under undeclared root: ${JSON.stringify(lit)}`,
    });
  }
  return defects;
}

/** Candidate filter for Rule-3 path-shaped string literals (and live warm-up). */
export function looksLikeRepoRelativePath(s: string): boolean {
  if (s.length < 2) return false;
  if (/\s/.test(s)) return false;
  if (s.includes("\n") || s.includes("\0")) return false;
  if (/["'`]/.test(s)) return false;
  if (s.startsWith("@")) return false;
  if (s.includes("://")) return false;
  if (s.startsWith("/") || s.startsWith("~/")) return false;
  if (s === ".." || s.startsWith("../") || s.includes("/../") || s.endsWith("/..")) {
    return false;
  }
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
