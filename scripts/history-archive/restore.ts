/**
 * `pnpm history-archive:restore --store <dir>`: restore the committed
 * manifest into the served set (ADR 0023 §h, correction 2026-12-22). Exit 1
 * refuses the deploy; the previous verified set stays in service.
 */
import { parseArgs } from "node:util";

import { HISTORY_ARCHIVE_MANIFEST } from "../../lib/history-archive/manifest.ts";
import { restoreServedSet } from "./served-set.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { store: { type: "string" } },
    strict: true,
  });
  if (!values.store) throw new Error("--store <dir> is required");
  const result = await restoreServedSet({
    store: values.store,
    manifest: HISTORY_ARCHIVE_MANIFEST,
  });
  process.stdout.write(
    `${JSON.stringify({
      digest: result.digest,
      switched: result.switched,
      downloaded: result.downloaded,
      cuts: Object.fromEntries(result.cuts),
    })}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
