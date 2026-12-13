/**
 * Provider conformance canaries (docs/engineering/providers.md).
 *
 *   pnpm provider:canaries                       # run, print, exit 1 on findings
 *   pnpm provider:canaries --write-issues=true   # also open/edit/close the maintainer issue
 *
 * Read-only: no key, secret or repository variable. Issue writing uses the
 * `gh` CLI with the workflow's own token and is off unless asked for.
 */

import { execFileSync } from "node:child_process";

import {
  CANARY_ISSUE_LABEL,
  CANARY_ISSUE_TITLE,
  planIssueAction,
} from "../lib/architecture/provider-canaries/issue-body.js";
import { runProviderCanaries } from "../lib/architecture/provider-canaries/run.js";
import {
  findingsOf,
  type CanaryResult,
  type IssueAction,
  type IssueContext,
  type OpenCanaryIssue,
} from "../lib/architecture/provider-canaries/types.js";
import { runLayerZeroWireCanary } from "./lib/provider-canary-layerzero.js";

function parseWriteIssues(argv: readonly string[]): boolean {
  const arg = argv.find((a) => a.startsWith("--write-issues"));
  if (arg == null) return false;
  const value = arg === "--write-issues" ? "true" : arg.slice("--write-issues=".length);
  if (value !== "true" && value !== "false") {
    throw new Error(`--write-issues must be true or false (got ${arg})`);
  }
  return value === "true";
}

function runContext(): IssueContext {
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

function findOpenIssue(): OpenCanaryIssue | null {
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
  const hit = issues.find((i) => i.title === CANARY_ISSUE_TITLE);
  return hit == null ? null : { number: hit.number, body: hit.body };
}

function applyIssueAction(action: IssueAction): void {
  switch (action.kind) {
    case "none":
      process.stdout.write("issue: no change\n");
      return;
    case "create":
      gh(
        ["issue", "create", "--title", action.title, "--label", CANARY_ISSUE_LABEL, "--body-file", "-"],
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

function printResults(results: readonly CanaryResult[]): void {
  for (const r of results) {
    const status =
      r.findings.length > 0 ? "FAIL" : r.notMeasured != null ? "skip" : "ok  ";
    process.stdout.write(`${status} ${r.canary} ${r.check} ${r.subject}\n`);
    if (r.findings.length === 0 && r.notMeasured != null) {
      process.stdout.write(`       not measured: ${r.notMeasured}\n`);
    }
    for (const f of r.findings) {
      process.stdout.write(`       expected: ${f.expected}\n       observed: ${f.observed}\n`);
    }
  }
}

async function main(): Promise<void> {
  const writeIssues = parseWriteIssues(process.argv.slice(2));
  const libResults = await runProviderCanaries();
  const results = [...libResults, ...(await runLayerZeroWireCanary())];
  const findings = findingsOf(results);
  printResults(results);
  process.stdout.write(
    `\ncanaries: ${results.length}, not measured: ${results.filter((r) => r.notMeasured != null).length}, findings: ${findings.length}\n`,
  );
  if (writeIssues) {
    applyIssueAction(
      planIssueAction({ findings, ctx: runContext(), open: findOpenIssue() }),
    );
  }
  if (findings.length > 0) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
