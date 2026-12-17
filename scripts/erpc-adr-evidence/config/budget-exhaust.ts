/**
 * Design property: exhausted history budget refuses rather than forwarding.
 * Tight harness period (2/min) on history-only.
 */
import { buildEvidenceConfig, designOpts } from "./shared";

export default buildEvidenceConfig(
  designOpts({
    profile: "budget-exhaust",
    historyBudgetMaxCount: 2,
    historyBudgetPeriod: "1m",
    includeHeadRefuse: false,
    includeHeadEmpty: false,
    historyOnly: true,
    cacheEnabled: false,
    historyScore: 2,
  }),
);
