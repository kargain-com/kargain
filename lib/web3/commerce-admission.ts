/**
 * Sole commerce admission composer: mode presence then census-then-session.
 * Mode follows from the capability — a caller cannot pair an auction
 * capability with the fixed-price mode. Available EVM packs the mode
 * contract address with the session address and chain.
 *
 * Not a second admission owner: session/support refusals are
 * {@link SurfaceAdmissionRefusal} carried unchanged from {@link admitSurface}.
 */

import {
  commerceModeAbsentCopy,
  resolveCommerceMode,
  type CommerceMode,
} from "@/lib/commerce/mode";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import type { ActiveAccount } from "@/lib/web3/active-account";
import {
  COMMERCIAL_ACTIVE,
  type CommercialRegistry,
} from "@/lib/web3/commercial-active";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";
import {
  admitSurface,
  isSurfaceAdmissionAvailable,
  surfaceAdmissionRefusalCopy,
  type SurfaceAdmissionRefusal,
  type SurfaceAdmissionRefusalCopy,
} from "@/lib/web3/surface-admission";
import type { SurfaceSupportTable } from "@/lib/web3/surface-support";
import type { SvmWriteOwnerId } from "@/lib/web3/svm-write-owner-refusal";

/** Commerce write capabilities whose mode is fixed-price. */
export const FIXED_PRICE_COMMERCE_CAPABILITIES = [
  "fixed_price_open_direct",
  "fixed_price_open_from_mandate",
  "fixed_price_set_price",
  "fixed_price_set_settlement_note",
  "fixed_price_buy",
  "fixed_price_owner_withdraw",
  "fixed_price_agent_withdraw",
  "fixed_price_confirm_external_payment",
  "fixed_price_grant_mandate",
  "fixed_price_revoke_mandate",
  "fixed_price_lower_floor",
  "fixed_price_lower_commission",
  "fixed_price_request_recall",
  "fixed_price_force_recall",
] as const;

/** Commerce write capabilities whose mode is ascending. */
export const ASCENDING_COMMERCE_CAPABILITIES = [
  "ascending_open_direct",
  "ascending_open_from_mandate",
  "ascending_bid",
  "ascending_cancel",
  "ascending_agent_withdraw",
  "ascending_settle",
  "ascending_complete_reversal",
  "ascending_grant_mandate",
  "ascending_revoke_mandate",
  "ascending_lower_floor",
  "ascending_lower_commission",
  "ascending_request_recall",
  "ascending_force_recall",
  "ascending_confirm_receipt",
  "ascending_release_funds",
  "ascending_abandon_reversal",
  "ascending_open_challenge",
  "ascending_withdraw_challenge",
  "ascending_judge_challenge",
  "ascending_conclude_challenge",
] as const;

export type FixedPriceCommerceCapability =
  (typeof FIXED_PRICE_COMMERCE_CAPABILITIES)[number];
export type AscendingCommerceCapability =
  (typeof ASCENDING_COMMERCE_CAPABILITIES)[number];
export type CommerceCapability =
  | FixedPriceCommerceCapability
  | AscendingCommerceCapability;

const FIXED_PRICE_SET: ReadonlySet<string> = new Set(
  FIXED_PRICE_COMMERCE_CAPABILITIES,
);
const ASCENDING_SET: ReadonlySet<string> = new Set(
  ASCENDING_COMMERCE_CAPABILITIES,
);

export function isCommerceCapability(
  value: string,
): value is CommerceCapability {
  return FIXED_PRICE_SET.has(value) || ASCENDING_SET.has(value);
}

/** Mode implied by the capability — never supplied by the caller. */
export function commerceModeOfCapability(
  capability: CommerceCapability,
): CommerceMode {
  if (FIXED_PRICE_SET.has(capability)) return "fixedPrice";
  return "ascending";
}

/**
 * Dual-VM write owner for a commerce capability. `null` means no Solana
 * write owner is registered; a later Solana write extends this table.
 */
export type CommerceSvmWriteOwner = {
  readonly id: SvmWriteOwnerId;
  readonly names: readonly string[];
};

const NO_SVM_WRITE_OWNERS = Object.fromEntries(
  [
    ...FIXED_PRICE_COMMERCE_CAPABILITIES,
    ...ASCENDING_COMMERCE_CAPABILITIES,
  ].map((capability) => [capability, null]),
) as { [K in CommerceCapability]: null };

export const COMMERCE_SVM_WRITE_OWNERS: {
  readonly [K in CommerceCapability]: CommerceSvmWriteOwner | null;
} = {
  ...NO_SVM_WRITE_OWNERS,
  fixed_price_open_direct: {
    id: "openFixedPriceConsignment",
    names: ["openFixedPriceConsignment", "useOpenFixedPriceConsignment"],
  },
  fixed_price_buy: {
    id: "fixedPriceBuy",
    names: ["fixedPriceBuy", "useFixedPriceBuy"],
  },
  fixed_price_owner_withdraw: {
    id: "fixedPriceOwnerWithdraw",
    names: ["fixedPriceOwnerWithdraw", "useFixedPriceOwnerWithdraw"],
  },
};

export type CommerceAdmissionModeAbsent =
  | {
      readonly status: "mode_absent";
      readonly cause: "unresolved_namespace";
    }
  | {
      readonly status: "mode_absent";
      readonly cause: "mode_not_on_namespace" | "mode_address_unusable";
      readonly namespace: number;
    };

export type CommerceAdmissionRefused = {
  readonly status: "admission_refused";
  readonly refusal: SurfaceAdmissionRefusal;
};

export type CommerceAdmissionAvailableEvm = {
  readonly status: "available";
  readonly family: "evm";
  readonly namespace: number;
  readonly mode: CommerceMode;
  readonly modeAddress: `0x${string}`;
  readonly sessionAddress: `0x${string}`;
  readonly chainId: number;
};

export type CommerceAdmissionAvailableSvm = {
  readonly status: "available";
  readonly family: "svm";
  readonly namespace: number;
  readonly mode: CommerceMode;
  readonly modeAddress: ProtocolOwner;
};

export type CommerceAdmissionAvailable =
  | CommerceAdmissionAvailableEvm
  | CommerceAdmissionAvailableSvm;

export type CommerceAdmissionRefusal =
  | CommerceAdmissionModeAbsent
  | CommerceAdmissionRefused;

export type CommerceAdmission =
  | CommerceAdmissionAvailable
  | CommerceAdmissionRefusal;

/**
 * Admit a commerce write. Order: mode presence → {@link admitSurface}.
 * Capability selects the mode; the type forbids pairing an auction
 * capability with the fixed-price mode.
 */
export function admitCommerce(
  account: ActiveAccount,
  capability: CommerceCapability,
  namespace: number | null | undefined,
  registry: CommercialRegistry = COMMERCIAL_ACTIVE,
  table?: SurfaceSupportTable,
): CommerceAdmission {
  const mode = commerceModeOfCapability(capability);
  const resolved = resolveCommerceMode(mode, namespace, registry);
  if (resolved.status === "absent") {
    if (resolved.cause === "unresolved_namespace") {
      return { status: "mode_absent", cause: "unresolved_namespace" };
    }
    return {
      status: "mode_absent",
      cause: resolved.cause,
      namespace: resolved.namespace,
    };
  }
  const admission = admitSurface(
    account,
    capability,
    resolved.namespace,
    registry,
    table,
  );
  if (!isSurfaceAdmissionAvailable(admission)) {
    return { status: "admission_refused", refusal: admission };
  }
  if (admission.family === "evm") {
    if (!isEvmHexAddress(resolved.address)) {
      return {
        status: "mode_absent",
        cause: "mode_address_unusable",
        namespace: resolved.namespace,
      };
    }
    return {
      status: "available",
      family: "evm",
      namespace: admission.namespace,
      mode,
      modeAddress: resolved.address,
      sessionAddress: admission.address,
      chainId: admission.chainId,
    };
  }
  return {
    status: "available",
    family: "svm",
    namespace: admission.namespace,
    mode,
    modeAddress: resolved.address,
  };
}

export function isCommerceAdmissionAvailable(
  admission: CommerceAdmission,
): admission is CommerceAdmissionAvailable {
  return admission.status === "available";
}

export function isCommerceAdmissionRefusal(
  admission: CommerceAdmission,
): admission is CommerceAdmissionRefusal {
  return admission.status !== "available";
}

/** Packed EVM write fields — components must not compare `.family`. */
export function commerceAdmissionEvmPacked(
  admission: CommerceAdmission,
): {
  readonly modeAddress: `0x${string}`;
  readonly sessionAddress: `0x${string}`;
  readonly chainId: number;
} | undefined {
  if (admission.status === "available" && admission.family === "evm") {
    return {
      modeAddress: admission.modeAddress,
      sessionAddress: admission.sessionAddress,
      chainId: admission.chainId,
    };
  }
  return undefined;
}

/**
 * Dimmed control is only for an action this network does not support.
 * Session refusals keep the surface sentence and the connect action.
 */
export function commerceAdmissionShowsDimmedControl(
  admission: CommerceAdmission,
): boolean {
  if (admission.status === "mode_absent") return true;
  return (
    admission.status === "admission_refused" &&
    admission.refusal.status === "support_refused"
  );
}

/**
 * Sole sentence owner for {@link CommerceAdmissionRefusal}.
 * Mode absence delegates to {@link commerceModeAbsentCopy};
 * admission refusals delegate to {@link surfaceAdmissionRefusalCopy}.
 */
export function commerceAdmissionRefusalCopy(
  refusal: CommerceAdmissionRefusal,
  opts?: { readonly disconnectedTitle?: string },
): SurfaceAdmissionRefusalCopy {
  if (refusal.status === "mode_absent") {
    return {
      title: commerceModeAbsentCopy(refusal.cause),
      description: "",
    };
  }
  return surfaceAdmissionRefusalCopy(refusal.refusal, opts);
}

export function commerceAdmissionCauseCopy(
  refusal: CommerceAdmissionRefusal,
): string {
  return commerceAdmissionRefusalCopy(refusal).title;
}
