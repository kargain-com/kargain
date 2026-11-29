/**
 * Thin CLI: decide whether the required `gates` check is green.
 * Pure decision in lib/architecture/ci-verify-partition.ts.
 *
 * Env (set by the aggregator job):
 *   AFFECTED_AREAS_CONCLUSION
 *   ALWAYS_ON_CONCLUSION
 *   E2E_CONCLUSION / SVM_CONCLUSION / SVM_INGEST_CONCLUSION
 *   AFFECTED_TOOLCHAIN_JOBS — comma-separated job ids that must not skip
 *
 * Exit 0 when green; 1 when red. Prints reason.
 */
import {
  decideGatesAggregator,
  type CiJobId,
  type JobConclusion,
} from "../lib/architecture/ci-verify-partition.ts";

function conclusion(name: string): JobConclusion {
  const raw = (process.env[name] ?? "unknown").trim().toLowerCase();
  if (
    raw === "success" ||
    raw === "failure" ||
    raw === "cancelled" ||
    raw === "skipped" ||
    raw === "unknown"
  ) {
    return raw;
  }
  // GitHub sometimes uses "canceled" (US spelling).
  if (raw === "canceled") return "cancelled";
  return "unknown";
}

function main(): void {
  const affectedRaw = (process.env.AFFECTED_TOOLCHAIN_JOBS ?? "").trim();
  const affectedToolchainJobs = (
    affectedRaw.length === 0 ? [] : affectedRaw.split(",")
  )
    .map((s) => s.trim())
    .filter(Boolean) as CiJobId[];

  const decision = decideGatesAggregator({
    affectedAreas: conclusion("AFFECTED_AREAS_CONCLUSION"),
    alwaysOn: conclusion("ALWAYS_ON_CONCLUSION"),
    toolchain: {
      e2e: conclusion("E2E_CONCLUSION"),
      svm: conclusion("SVM_CONCLUSION"),
      "svm-ingest": conclusion("SVM_INGEST_CONCLUSION"),
    },
    affectedToolchainJobs,
  });
  process.stdout.write(decision.reason + "\n");
  process.exit(decision.ok ? 0 : 1);
}

main();
