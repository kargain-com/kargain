import type { ProviderCanaryId } from "@/lib/architecture/providers";

/**
 * One observed deviation. Expected and observed values are text a maintainer can
 * read in a public issue: no secrets, no private hosts.
 */
export type Finding = {
  canary: ProviderCanaryId;
  /** Sub-check inside the canary, for example `turbo-deposit`. */
  check: string;
  /** What was probed, for example a service row and token. */
  subject: string;
  expected: string;
  observed: string;
};

/**
 * Outcome of one probed subject. Green when `findings` is empty and
 * `notMeasured` is absent. `notMeasured` names why a subject could not be
 * measured (the service holds nothing to measure): printed, never a finding.
 */
export type CanaryResult = {
  canary: ProviderCanaryId;
  check: string;
  subject: string;
  findings: readonly Finding[];
  notMeasured?: string;
};

/** Where and when a run observed the findings. */
export type IssueContext = {
  runUrl: string | null;
  commit: string | null;
  observedAt: string;
};

/** Open `maintainer` issue as read back from the tracker. */
export type OpenCanaryIssue = {
  number: number;
  body: string;
};

export type IssueAction =
  | { kind: "none" }
  | { kind: "create"; title: string; body: string }
  | { kind: "edit"; number: number; body: string }
  | { kind: "close"; number: number; comment: string };

export function findingsOf(results: readonly CanaryResult[]): Finding[] {
  return results.flatMap((r) => [...r.findings]);
}
