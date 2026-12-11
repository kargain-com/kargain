/**
 * CLI: poll metadata-capture GET /ready until HTTP 200 or timeout; exit 1 by name.
 * On success stdout is only the decimal HTTP status (deploy evidence capture).
 */
import {
  metadataCaptureDidNotBecomeReadyMessage,
  waitForMetadataCaptureReady,
} from "./lib/metadata-capture-readiness-probe.js";

async function main(): Promise<void> {
  const result = await waitForMetadataCaptureReady();
  if (result.ok) {
    process.stderr.write(
      `metadata-capture ready probe ok status=${result.status} elapsedMs=${result.elapsedMs}\n`,
    );
    process.stdout.write(`${result.status}\n`);
    process.exit(0);
  }
  const msg = metadataCaptureDidNotBecomeReadyMessage(result);
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(
    `metadata-capture ready probe failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
