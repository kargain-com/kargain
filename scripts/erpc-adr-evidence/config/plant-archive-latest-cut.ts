/**
 * Planted case: same archive row as the design path. The stub answers
 * `latest` with its cut (Compose `ARCHIVE_STUB_KIND=archive_latest_cut`).
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessArchiveCuts, harnessArchiveTable } from "./harness-tables";

export default buildErpcConfig(harnessArchiveTable(), harnessArchiveCuts());
