/**
 * Sole scanner for endpoint-base literals (provider host policy).
 *
 * TypeScript / JavaScript: string literals, no-substitution templates and the
 * static head of template expressions, read through the TypeScript AST — comments
 * are never counted. Workflow YAML and shell scripts: line text without full-line
 * comments. Loopback hosts are exempt; scheme-only placeholders and URLs whose
 * host is dynamic are skipped.
 */

import fs from "node:fs";
import path from "node:path";

import ts from "typescript";

import { listTrackedFiles } from "./policy-content-search.ts";

export type UrlHit = {
  /** Repository-relative path. */
  file: string;
  /** Static URL text (scheme, host, optional path head), query and fragment removed. */
  url: string;
};

const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'`<>()\\,;|{}\]\[^$]*/g;

const LOOPBACK_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;

function hostOf(url: string): string {
  const afterScheme = url.slice(url.indexOf("://") + 3);
  const end = afterScheme.search(/[/?#:]/);
  return end < 0 ? afterScheme : afterScheme.slice(0, end);
}

function isConcreteHost(host: string): boolean {
  if (host.length === 0) return false;
  if (host.endsWith(".") || host.endsWith("-")) return false;
  return host.includes(".") || LOOPBACK_HOST_RE.test(host);
}

/** URL heads inside one static text chunk. `dynamicTail` = the chunk is a template head. */
export function urlHeadsInText(text: string, dynamicTail: boolean): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    const cut = url.search(/[?#]/);
    if (cut >= 0) url = url.slice(0, cut);
    const reachesEnd = m.index + m[0].length === text.length;
    const host = hostOf(url);
    // `https://api.${x}` — host continues into the dynamic part.
    if (dynamicTail && reachesEnd && !url.slice(url.indexOf("://") + 3).includes("/")) {
      if (!isConcreteHost(host)) continue;
    }
    if (!isConcreteHost(host)) continue;
    if (LOOPBACK_HOST_RE.test(host)) continue;
    out.push(url.replace(/[.]+$/, ""));
  }
  return out;
}

export function scanSourceText(file: string, text: string): UrlHit[] {
  const kind = /\.(tsx?|mts|cts)$/.test(file)
    ? file.endsWith("x")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const hits: UrlHit[] = [];
  const add = (chunk: string, dynamicTail: boolean) => {
    for (const url of urlHeadsInText(chunk, dynamicTail)) hits.push({ file, url });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      add(node.text, false);
    } else if (ts.isTemplateExpression(node)) {
      add(node.head.text, true);
      for (const span of node.templateSpans) add(span.literal.text, ts.isTemplateMiddle(span.literal));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function scanTextLines(file: string, text: string): UrlHit[] {
  const hits: UrlHit[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("#")) continue;
    const line = raw.replace(/\s#.*$/, "");
    for (const url of urlHeadsInText(line, true)) hits.push({ file, url });
  }
  return hits;
}

const SOURCE_DIRS = [
  "lib",
  "app",
  "components",
  "hooks",
  "scripts",
  "src",
  "metadata-capture",
  "svm-ingest",
] as const;

/** The registry declares every base; it is not a holder of one. */
export const PROVIDER_REGISTRY_FILE = "lib/architecture/providers.ts";

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

/** Tracked files the host policy reads, repository-relative. */
export function listHostPolicyFiles(root: string): string[] {
  const files = listTrackedFiles(root);
  return files
    .filter((f) => {
      if (f.endsWith(".d.ts") || f === PROVIDER_REGISTRY_FILE) return false;
      if (SOURCE_EXT_RE.test(f)) {
        const top = f.split("/")[0] ?? "";
        return (SOURCE_DIRS as readonly string[]).includes(top);
      }
      if (/^\.github\/.+\.ya?ml$/.test(f)) return true;
      return f.endsWith(".sh");
    })
    .sort();
}

export function scanRepository(root: string): UrlHit[] {
  const hits: UrlHit[] = [];
  for (const file of listHostPolicyFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    hits.push(
      ...(SOURCE_EXT_RE.test(file)
        ? scanSourceText(file, text)
        : scanTextLines(file, text)),
    );
  }
  return hits;
}
