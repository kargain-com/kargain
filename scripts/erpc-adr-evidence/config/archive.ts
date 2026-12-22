/** Archive profile: Base Sepolia pool, one head-floor primary plus the archive. */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessArchiveCuts, harnessArchiveTable } from "./harness-tables";

export default buildErpcConfig(harnessArchiveTable(), harnessArchiveCuts());
