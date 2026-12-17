/** P1: head_refuse floor configured below its true floor. */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessPlantLowFloorTable } from "./harness-tables";

export default buildErpcConfig(harnessPlantLowFloorTable());
