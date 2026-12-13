/**
 * Script-owned provider canary: LayerZero read-only wiring and live metadata.
 * Lives under `scripts/` because it drives the wire tooling and `lib/` must not
 * import `scripts/`; its verdict is the pure one in the canary library.
 */

import type { CanaryResult } from "../../lib/architecture/provider-canaries/types.js";
import {
  verdictLayerZeroWire,
  type LayerZeroWireObservation,
} from "../../lib/architecture/provider-canaries/verdicts.js";
import { runBridgeWire } from "../bridge-wire.js";
import {
  buildSnapshotFromMetadata,
  fetchLayerZeroMetadata,
  readCommittedSnapshotFile,
} from "./layerzero-metadata.js";

async function metadataError(nowMs: number): Promise<string | null> {
  try {
    const raw = await fetchLayerZeroMetadata();
    const committed = readCommittedSnapshotFile();
    buildSnapshotFromMetadata(
      raw,
      new Date(nowMs).toISOString(),
      committed ?? undefined,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function runLayerZeroWireCanary(
  nowMs: number = Date.now(),
): Promise<CanaryResult[]> {
  let observation: LayerZeroWireObservation;
  try {
    const { errors } = await runBridgeWire(["--read-only"]);
    observation = {
      kind: "ran",
      wireErrors: errors,
      metadataError: await metadataError(nowMs),
    };
  } catch (err) {
    observation = {
      kind: "threw",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  return [
    {
      canary: "layerzero-wire",
      check: "layerzero-wire",
      subject: "bridge:wire:read-only",
      findings: verdictLayerZeroWire({ observation }),
    },
  ];
}
