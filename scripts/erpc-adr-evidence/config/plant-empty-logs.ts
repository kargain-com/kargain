/** P2: admit an upstream that answers empty eth_getLogs below its floor. */
import { buildEvidenceConfig, designOpts } from "./shared";

export default buildEvidenceConfig(
  designOpts({
    profile: "plant-empty-logs",
    includeHeadRefuse: false,
    includeHeadEmpty: true,
    headFloor: 0,
  }),
);
