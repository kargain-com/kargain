/**
 * CLI: probe the production eRPC upstream table (ADR 0022 §b).
 * Exit 0 only when every table upstream is admitted under its role.
 * Human diagnostics on stderr; one JSON summary line on stdout.
 */
import {
  probeErpcUpstreamTable,
  type ErpcUpstreamTableProbeResult,
} from "./lib/ponder-rpc-probe.js";

async function main(): Promise<void> {
  const results: ErpcUpstreamTableProbeResult[] = await probeErpcUpstreamTable();
  let allOk = true;
  for (const result of results) {
    for (const u of result.upstreams) {
      process.stderr.write(
        `erpc-upstream-probe chain=${result.chainId} id=${u.id} role=${u.role} url=${u.url} verdict=${u.verdict} admitted=${u.admitted} configuredFloor=${u.configuredFloor}${
          u.measuredFloor != null ? ` measuredFloor=${u.measuredFloor}` : ""
        }${u.head != null ? ` head=${u.head}` : ""}${
          u.detail ? ` detail=${u.detail}` : ""
        }\n`,
      );
    }
    if (!result.ok) allOk = false;
  }
  process.stdout.write(`${JSON.stringify({ ok: allOk, results })}\n`);
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(
    `erpc-upstream-probe failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
