/**
 * The scenario matrix of the storage automaton ADR model
 * (`storage-automaton.mjs`) and of its port (`storage-port-sim-harness.ts`):
 * one list of names, one owner. Each side builds its own configuration under
 * these names; the model asserts that its scenarios are exactly this list, and
 * the port test asserts that every name has a port counterpart or is the
 * reported residual.
 */

export const MODEL_CHAINS = ["evm", "svm"] as const;
export const MODEL_CREDIT_MODES = ["resubmit", "background"] as const;

/** Slugs run on both VMs, in the order the model lists them. */
export const COMMON_SLUGS = [
  "plain",
  "service-lag",
  "submit-5xx",
  "partial-balance",
  "enough-balance",
  "reject-then-ok",
  "tab-closed-in-prompt",
  "tab-closed-never-sent",
  "two-tabs",
  "free-after-first",
  "upload-lost-ack",
  "upload-lost-ack-dupcharge",
  "upload-net-before",
  "free-tier-revoked",
  "meta-only-free",
  "slow-service-then-free",
  "tab-closed-mid",
] as const;

/** Slugs that need an EVM nonce (replacement, reorg, a wallet-queued dApp tx). */
export const EVM_ONLY_SLUGS = [
  "speedup",
  "cancel",
  "cancel-then-reorg",
  "closed-with-wallet-queued-tx",
] as const;

export type ModelChain = (typeof MODEL_CHAINS)[number];
export type ModelCreditMode = (typeof MODEL_CREDIT_MODES)[number];
export type CommonSlug = (typeof COMMON_SLUGS)[number];
export type EvmOnlySlug = (typeof EVM_ONLY_SLUGS)[number];
export type ModelSlug = CommonSlug | EvmOnlySlug;

/** `${chain}/${credit}/${slug}` for every model scenario. */
export const MODEL_SCENARIO_NAMES: readonly string[] = MODEL_CHAINS.flatMap(
  (chain) =>
    MODEL_CREDIT_MODES.flatMap((credit) =>
      (
        [...COMMON_SLUGS, ...(chain === "evm" ? EVM_ONLY_SLUGS : [])] as readonly ModelSlug[]
      ).map((slug) => `${chain}/${credit}/${slug}`),
    ),
);

/** Residual risk: reported separately, expected red, never design-green. */
export const RESIDUAL_SCENARIO_NAMES = [
  "evm/resubmit/tab-closed-late-broadcast(residual)",
] as const;
