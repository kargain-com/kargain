/**
 * Production eRPC TypeScript config entry (ADR 0022 §j / #144).
 * Differs from the harness only by the upstream table passed to the shared builder.
 */
import {
  buildErpcConfig,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
} from "../../../lib/architecture/erpc-upstream-config";

export default buildErpcConfig(PRODUCTION_ERPC_UPSTREAM_TABLE);
