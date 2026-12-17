/**
 * Sole owner of the canary command-line and maintainer-issue plumbing.
 * Entry points supply only the run function and the issue copy.
 */

import { execFileSync } from "node:child_process";

import {
  CANARY_ISSUE_LABEL,
  planIssueAction,
  type IssueCopy,
} from "../../lib/architecture/provider-canaries/issue-body.js";
import {
  findingsOf,
  type CanaryResult,
  type IssueAction,
  type IssueContext,
  type OpenCanaryIssue,
} from "../../lib/architecture/provider-canaries/types.js";

export function parseWriteIssues(argv: readonly string[]): boolean {
  const arg = argv.find((a) => a.startsWith("--write-issues"));
  if (arg == null) return false;
  const value = arg === "--write-issues" ? "true" : arg.slice("--write-issues=".length);
  if (value !== "true" && value !== "false") {
    throw new Error(`--write-issues must be true or false (got ${arg})`);
  }
  return value === "true";
}

export function runContext(): IssueContext {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA } =
    process.env;
  const runUrl =
    GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
      ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
      : null;
  return {
    runUrl,
    commit: GITHUB_SHA ?? null,
    observedAt: new Date().toISOString(),
  };
}

function gh(args: readonly string[], input?: string): string {
  return execFileSync("gh", [...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

export function findOpenIssue(title: string): OpenCanaryIssue | null {
  const raw = gh([
    "issue",
    "list",
    "--label",
    CANARY_ISSUE_LABEL,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,title,body",
  ]);
  const issues = JSON.parse(raw) as {
    number: number;
    title: string;
    body: string;
  }[];
  const hit = issues.find((i) => i.title === title);
  return hit == null ? null : { number: hit.number, body: hit.body };
}

export function applyIssueAction(action: IssueAction): void {
  switch (action.kind) {
    case "none":
      process.stdout.write("issue: no change\n");
      return;
    case "create":
      gh(
        [
          "issue",
          "create",
          "--title",
          action.title,
          "--label",
          CANARY_ISSUE_LABEL,
          "--body-file",
          "-",
        ],
        action.body,
      );
      process.stdout.write("issue: created\n");
      return;
    case "edit":
      gh(["issue", "edit", String(action.number), "--body-file", "-"], action.body);
      process.stdout.write(`issue: edited #${action.number}\n`);
      return;
    case "close":
      gh(["issue", "close", String(action.number), "--comment", action.comment]);
      process.stdout.write(`issue: closed #${action.number}\n`);
      return;
  }
}

export function printResults(results: readonly CanaryResult[]): void {
  for (const r of results) {
    const status = r.findings.length > 0 ? "FAIL" : "ok  ";
    process.stdout.write(`${status} ${r.canary} ${r.check} ${r.subject}\n`);
    for (const f of r.findings) {
      process.stdout.write(`       expected: ${f.expected}\n       observed: ${f.observed}\n`);
    }
  }
}

/**
 * Run canaries, print, optionally write the maintainer issue, exit 1 on findings.
 * `summaryLabel` is the count line prefix (`canaries` / `liveness`).
 */
export async function runCanaryCli(args: {
  run: () => Promise<readonly CanaryResult[]>;
  copy: IssueCopy;
  summaryLabel: string;
  argv?: readonly string[];
}): Promise<void> {
  const writeIssues = parseWriteIssues(args.argv ?? process.argv.slice(2));
  const results = await args.run();
  const findings = findingsOf(results);
  printResults(results);
  process.stdout.write(
    `\n${args.summaryLabel}: ${results.length}, findings: ${findings.length}\n`,
  );
  if (writeIssues) {
    applyIssueAction(
      planIssueAction({
        findings,
        ctx: runContext(),
        open: findOpenIssue(args.copy.title),
        copy: args.copy,
      }),
    );
  }
  if (findings.length > 0) process.exit(1);
}
