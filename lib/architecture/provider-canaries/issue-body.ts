import { createHash } from "node:crypto";

import type {
  Finding,
  IssueAction,
  IssueContext,
  OpenCanaryIssue,
} from "@/lib/architecture/provider-canaries/types";

export const CANARY_ISSUE_TITLE = "Provider canaries report findings";
export const LIVENESS_ISSUE_TITLE = "Indexer liveness reports findings";
export const CANARY_ISSUE_LABEL = "maintainer";

const FINGERPRINT_RE = /<!-- provider-canaries:fingerprint=([0-9a-f]{64}) -->/;
const VALUE_MAX_CHARS = 600;

export type IssueCopy = {
  title: string;
  intro: string;
  closeVerb: string;
};

/** Daily provider canaries — default issue copy. */
export const PROVIDER_CANARY_ISSUE_COPY: IssueCopy = {
  title: CANARY_ISSUE_TITLE,
  intro:
    "The daily provider canaries observed a deviation from what the product expects. Each finding names the expected and the observed value.",
  closeVerb: "All provider canaries passed",
};

/** Indexer liveness canary — distinct title so daily green cannot close it. */
export const INDEXER_LIVENESS_ISSUE_COPY: IssueCopy = {
  title: LIVENESS_ISSUE_TITLE,
  intro:
    "The indexer liveness canary observed a deviation from what the product expects. Each finding names the expected and the observed value.",
  closeVerb: "Indexer liveness passed",
};

function sortedFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      a.canary.localeCompare(b.canary) ||
      a.check.localeCompare(b.check) ||
      a.subject.localeCompare(b.subject),
  );
}

/** Stable over the findings only — not over the run link, commit or time. */
export function findingsFingerprint(findings: readonly Finding[]): string {
  const canonical = sortedFindings(findings).map((f) => [
    f.canary,
    f.check,
    f.subject,
    f.expected,
    f.observed,
  ]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function code(value: string): string {
  const flat = value.replace(/\s+/g, " ").replace(/`/g, "'").trim();
  const bounded =
    flat.length > VALUE_MAX_CHARS ? `${flat.slice(0, VALUE_MAX_CHARS)}…` : flat;
  return `\`${bounded}\``;
}

/** Maintainer issue markdown. Public text: English, no secrets, no private hosts. */
export function renderIssueBody(
  findings: readonly Finding[],
  ctx: IssueContext,
  copy: IssueCopy = PROVIDER_CANARY_ISSUE_COPY,
): string {
  const lines: string[] = [];
  lines.push(
    `<!-- provider-canaries:fingerprint=${findingsFingerprint(findings)} -->`,
  );
  lines.push(copy.intro);
  lines.push("");
  lines.push(`Findings: ${findings.length}`);
  lines.push("");
  for (const f of sortedFindings(findings)) {
    lines.push(`### ${f.check}: ${f.subject}`);
    lines.push("");
    lines.push(`- Canary: ${code(f.canary)}`);
    lines.push(`- Expected: ${code(f.expected)}`);
    lines.push(`- Observed: ${code(f.observed)}`);
    lines.push("");
  }
  lines.push("### Run");
  lines.push("");
  lines.push(`- Observed at: ${code(ctx.observedAt)}`);
  lines.push(`- Run: ${ctx.runUrl ?? "local run"}`);
  lines.push(`- Commit: ${ctx.commit == null ? "unknown" : code(ctx.commit)}`);
  lines.push("");
  lines.push(
    "Registry and checklist: `docs/engineering/providers.md`. The issue is edited when the findings change and closed by the first green run.",
  );
  return `${lines.join("\n")}\n`;
}

/**
 * One open issue: create on the first finding, edit only when the findings
 * change, close with a comment on the first green run.
 */
export function planIssueAction(args: {
  findings: readonly Finding[];
  ctx: IssueContext;
  open: OpenCanaryIssue | null;
  copy?: IssueCopy;
}): IssueAction {
  const { findings, ctx, open } = args;
  const copy = args.copy ?? PROVIDER_CANARY_ISSUE_COPY;
  if (findings.length === 0) {
    if (open == null) return { kind: "none" };
    const run = ctx.runUrl == null ? "a local run" : ctx.runUrl;
    return {
      kind: "close",
      number: open.number,
      comment: `${copy.closeVerb} in ${run} (commit ${ctx.commit ?? "unknown"}). Closing.`,
    };
  }
  const body = renderIssueBody(findings, ctx, copy);
  if (open == null) {
    return { kind: "create", title: copy.title, body };
  }
  const previous = FINGERPRINT_RE.exec(open.body)?.[1] ?? null;
  if (previous === findingsFingerprint(findings)) return { kind: "none" };
  return { kind: "edit", number: open.number, body };
}
