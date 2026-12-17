/**
 * Provider conformance canaries (docs/engineering/providers.md).
 *
 *   pnpm provider:canaries                       # run, print, exit 1 on findings
 *   pnpm provider:canaries --write-issues=true   # also open/edit/close the maintainer issue
 *
 * Read-only: no key, secret or repository variable. Issue writing uses the
 * `gh` CLI with the workflow's own token and is off unless asked for.
 */

import { PROVIDER_CANARY_ISSUE_COPY } from "../lib/architecture/provider-canaries/issue-body.js";
import { runProviderCanaries } from "../lib/architecture/provider-canaries/run.js";
import { runCanaryCli } from "./lib/canary-cli.js";
import { runLayerZeroWireCanary } from "./lib/provider-canary-layerzero.js";

async function main(): Promise<void> {
  await runCanaryCli({
    run: async () => [
      ...(await runProviderCanaries()),
      ...(await runLayerZeroWireCanary()),
    ],
    copy: PROVIDER_CANARY_ISSUE_COPY,
    summaryLabel: "canaries",
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
