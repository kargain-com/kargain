/**
 * Planted case: builder output with `headLagToleranceBlocks` 0 on the archive
 * row. Numbered history reads still serve; history `eth_getLogs` does not.
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessArchiveCuts, harnessArchiveTable } from "./harness-tables";

const cfg = buildErpcConfig(harnessArchiveTable(), harnessArchiveCuts()) as {
  projects: {
    upstreams: {
      id: string;
      evm: { headLagToleranceBlocks?: number };
    }[];
  }[];
};

for (const up of cfg.projects[0]!.upstreams) {
  if (up.id === "archive") {
    up.evm.headLagToleranceBlocks = 0;
  }
}

export default cfg;
