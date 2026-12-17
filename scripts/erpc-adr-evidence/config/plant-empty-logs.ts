/** P2: admit an upstream that answers empty eth_getLogs below its floor. */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessPlantEmptyLogsTable } from "./harness-tables";

export default buildErpcConfig(harnessPlantEmptyLogsTable());
