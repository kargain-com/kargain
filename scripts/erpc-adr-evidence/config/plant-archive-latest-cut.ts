/**
 * Planted case: the archive row of the design path pointed at a stub that
 * answers `latest` with its cut (a server defect the real server cannot have).
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessArchiveCuts, harnessArchiveLatestCutStubTable } from "./harness-tables";

export default buildErpcConfig(harnessArchiveLatestCutStubTable(), harnessArchiveCuts());
