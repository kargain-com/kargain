/**
 * ADR 0022 evidence — design profile (production-shaped).
 * Loaded by the pinned eRPC image as TypeScript (no YAML generation).
 */
import { buildEvidenceConfig, designOpts } from "./shared";

export default buildEvidenceConfig(designOpts());
