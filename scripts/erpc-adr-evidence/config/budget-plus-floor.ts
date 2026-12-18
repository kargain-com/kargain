/**
 * 18 Dec preflight shape: spent protected budget + head primary below floor.
 */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessBudgetPlusFloorTable } from "./harness-tables";

export default buildErpcConfig(harnessBudgetPlusFloorTable());
