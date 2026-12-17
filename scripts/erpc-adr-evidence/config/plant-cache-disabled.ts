/** P3: cache disabled — start after history stop must fail. */
import { buildEvidenceConfig, designOpts } from "./shared";

export default buildEvidenceConfig(
  designOpts({
    profile: "plant-cache-disabled",
    cacheEnabled: false,
  }),
);
