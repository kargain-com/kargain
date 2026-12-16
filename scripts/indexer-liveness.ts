/**
 * Public indexer liveness canary (#142).
 *
 *   pnpm indexer:liveness                       # run, print, exit 1 on findings
 *   pnpm indexer:liveness --write-issues=true   # also open/edit/close the maintainer issue
 *
 * Read-only: no key, secret or repository variable. Issue writing uses the
 * `gh` CLI with the workflow's own token and is off unless asked for.
 * Own schedule (`.github/workflows/indexer-liveness.yml`), separate from the
 * daily provider canaries.
 */

import { INDEXER_LIVENESS_ISSUE_COPY } from "../lib/architecture/provider-canaries/issue-body.js";
import { runIndexerLivenessCanary } from "../lib/architecture/provider-canaries/run.js";
import { runCanaryCli } from "./lib/canary-cli.js";

async function main(): Promise<void> {
  await runCanaryCli({
    run: () => runIndexerLivenessCanary(),
    copy: INDEXER_LIVENESS_ISSUE_COPY,
    summaryLabel: "liveness",
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
