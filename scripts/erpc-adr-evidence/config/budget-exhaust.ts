/**
 * Design property: exhausted history budget refuses rather than forwarding.
 * Tight harness period (2/min) on history-only.
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessBudgetExhaustTable } from "./harness-tables";

export default buildErpcConfig(harnessBudgetExhaustTable());
