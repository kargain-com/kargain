/** P3: cache disabled — start after history stop must fail. */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessPlantCacheDisabledTable } from "./harness-tables";

export default buildErpcConfig(harnessPlantCacheDisabledTable());
