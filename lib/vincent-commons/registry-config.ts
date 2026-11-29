/**
 * Pinned VincentAnchorRegistry descriptor for the Base Sepolia validation epoch.
 * CREATE2 deployment — same address on every EVM chain.
 * Canonical table: vincent repo `docs/contracts/README.md`.
 * On mainnet genesis, replace this descriptor in one place.
 */
export const VINCENT_REGISTRY = {
  registryAddress:
    "0x06667DB3795C70F34b7517D1Af1217D3167BE241" as `0x${string}`,
  chainId: 84532,
  /**
   * Client acceptance-bar policy (docs/architecture/vincent-commons.md#f-4).
   * The confirmation minimum is a pinned client parameter — data, not code:
   * 1 on Base Sepolia validation (N=2 active verifiers makes ≥2 independent
   * confirmations mathematically unreachable — publisher + one confirmer is
   * the maximum); ≥2 on mainnet. Canon selection is client policy by
   * Vincent PROTOCOL.md#9-anchoring-and-canon-selection
   * (https://github.com/kargain-com/vincent/blob/30b8b3fe1f7c74c72ed31d380f83322abcf2cb08/docs/PROTOCOL.md#9-anchoring-and-canon-selection).
   */
  acceptancePolicy: {
    minIndependentConfirmations: 1,
  },
} as const;
