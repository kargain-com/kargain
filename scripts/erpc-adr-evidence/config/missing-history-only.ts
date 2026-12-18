/**
 * Pure missing-history: every upstream is head-only below the start block.
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessMissingHistoryOnlyTable } from "./harness-tables";

export default buildErpcConfig(harnessMissingHistoryOnlyTable());
