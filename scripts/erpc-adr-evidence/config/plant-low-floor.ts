/** P1: head_refuse floor configured below its true floor. */
import { buildEvidenceConfig, designOpts } from "./shared";

export default buildEvidenceConfig(
  designOpts({
    profile: "plant-low-floor",
    headFloor: 0,
  }),
);
