/**
 * Seller share of a fixed-price lot.
 * Direct split: platform = ⌊price · feeBps / 10_000⌋; seller = price − platform.
 * Agented split uses {@link computeAgentedSplit} when the agent's terms are known.
 * When the lot fee cannot be read, the chrome labels the asking amount as
 * before fees. When the lot has an agent and the terms cannot be read, the
 * amount is unknown — never invent the direct split.
 */

import { computeAgentedSplit } from "@/lib/commerce/agented-split";
import {
  parseCompensationForm,
  type CompensationForm,
} from "@/lib/commerce/denomination";
import { SVM_NATIVE_SETTLEMENT_ASSET } from "@/lib/commerce/listing-settlement-display";
import { getAddress, zeroAddress } from "viem";

const BPS_DENOM = 10_000n;

export type SellerShare =
  | { readonly status: "known"; readonly amount: bigint }
  | { readonly status: "before_fees"; readonly amount: bigint }
  | { readonly status: "unknown" };

export function listingHasAgent(agent: string | null | undefined): boolean {
  if (agent == null) return false;
  const raw = agent.trim();
  if (raw.length === 0) return false;
  if (raw === SVM_NATIVE_SETTLEMENT_ASSET) return false;
  try {
    return getAddress(raw) !== zeroAddress;
  } catch {
    return true;
  }
}

export function sellerShareFromLotFee(input: {
  price: bigint;
  platformFeeBps: number | null | undefined;
}): SellerShare {
  if (
    input.platformFeeBps == null ||
    !Number.isInteger(input.platformFeeBps) ||
    input.platformFeeBps < 0
  ) {
    return { status: "before_fees", amount: input.price };
  }
  const feeBps = BigInt(input.platformFeeBps);
  const platform = (input.price * feeBps) / BPS_DENOM;
  return { status: "known", amount: input.price - platform };
}

export function listingSellerShare(input: {
  price: bigint;
  platformFeeBps: number | null | undefined;
  agent?: string | null;
  floor?: bigint | null;
  compensationForm?: CompensationForm | number | null;
  commissionBps?: number | null;
}): SellerShare {
  if (!listingHasAgent(input.agent)) {
    return sellerShareFromLotFee({
      price: input.price,
      platformFeeBps: input.platformFeeBps,
    });
  }
  const form =
    typeof input.compensationForm === "number"
      ? parseCompensationForm(input.compensationForm)
      : (input.compensationForm ?? null);
  if (
    input.platformFeeBps == null ||
    !Number.isInteger(input.platformFeeBps) ||
    input.platformFeeBps < 0 ||
    input.floor == null ||
    form == null ||
    input.commissionBps == null ||
    !Number.isInteger(input.commissionBps)
  ) {
    return { status: "unknown" };
  }
  const split = computeAgentedSplit({
    settled: input.price,
    floor: input.floor,
    compensationForm: form,
    commissionBps: input.commissionBps,
    platformFeeBps: BigInt(input.platformFeeBps),
  });
  if (!split.ok) return { status: "unknown" };
  return { status: "known", amount: split.ownerAmount };
}

export const SELLER_RECEIVES_AFTER_FEES =
  "Seller receives is after the platform fee snapshotted when the sale opened.";

export const SELLER_RECEIVES_BEFORE_FEES =
  "Seller receives is the asking price before fees.";

export const SELLER_RECEIVES_UNKNOWN =
  "Seller receives is not known without the agent terms.";
