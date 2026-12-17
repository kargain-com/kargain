/** Design profile: production builder + harness design table. */
import { buildErpcConfig } from "../../../lib/architecture/erpc-upstream-config";
import { harnessDesignTable } from "./harness-tables";

export default buildErpcConfig(harnessDesignTable());
