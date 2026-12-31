/**
 * Caller-side listing settlement display. Ponder indexing keeps
 * {@link deriveListingAskingPrice} / {@link resolveSettlementAssetMeta};
 * those files treat a non-EVM address as native and convert native with
 * ETH/USD. Product listing chrome consumes this owner instead.
 *
 * Native on SVM is the all-zero key, compared exactly. A non-native SVM
 * asset is never labelled SOL. SOL amounts stay in SOL.
 */

import { zeroAddress } from "viem";

import {
  DENOMINATION_KIND,
  type DenominationKind,
} from "@/lib/commerce/denomination";
import {
  deriveListingAskingPrice,
  formatListingAssetAsking,
  toAskingDisplaySource,
  type AskingDisplaySource,
  type ListingAskingPrice,
} from "@/lib/commerce/listing-price-display";
import { commercialActive, nativeUnitOf } from "@/lib/web3/commercial-active";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";

/** Canonical base58 of the 32-byte all-zero key. Native SOL settlement. */
export const SVM_NATIVE_SETTLEMENT_ASSET =
  "11111111111111111111111111111111";

export function isSvmNativeSettlementAsset(
  asset: string | null | undefined,
): boolean {
  return asset === SVM_NATIVE_SETTLEMENT_ASSET;
}

export function isEvmNativeSettlementAsset(
  asset: string | null | undefined,
): boolean {
  if (asset == null) return false;
  const raw = asset.trim();
  if (raw.length === 0) return false;
  return raw.toLowerCase() === zeroAddress;
}

/**
 * Native settlement for this namespace. SVM: exact all-zero key.
 * EVM: the zero address. Never treat an unparsable address as native.
 */
export function isNativeSettlementAsset(
  chainId: number,
  asset: string | null | undefined,
): boolean {
  const stack = commercialActive(chainId);
  if (stack?.vm === "svm") return isSvmNativeSettlementAsset(asset);
  return isEvmNativeSettlementAsset(asset);
}

export function listingSettlementUnitLabel(
  chainId: number,
  asset: string | null | undefined,
): string | null {
  const stack = commercialActive(chainId);
  if (stack == null) return null;
  if (stack.vm === "svm") {
    if (!isSvmNativeSettlementAsset(asset)) return null;
    return nativeUnitOf(stack).symbol;
  }
  const asking = deriveListingAskingPrice({
    denominationKind: DENOMINATION_KIND.Asset,
    price: 1n,
    asset,
    chainId,
  });
  return asking.status === "asset" ? asking.unitLabel : null;
}

/**
 * Asking facts for listing chrome. SVM native stays Asset/SOL; SVM token
 * or fiat is unresolved (never shown as SOL). EVM delegates to the
 * indexing Asking owner.
 */
export function deriveListingAskingPriceForDisplay(input: {
  denominationKind: DenominationKind | null | undefined;
  price: string | bigint | number | null | undefined;
  currencyCode?: string | null;
  asset?: string | null;
  chainId: number;
  erc20Decimals?: number | null;
}): ListingAskingPrice {
  const stack = commercialActive(input.chainId);
  if (stack?.vm === "svm") {
    if (input.denominationKind !== DENOMINATION_KIND.Asset) {
      return { status: "unresolved" };
    }
    if (!isSvmNativeSettlementAsset(input.asset)) {
      return { status: "unresolved" };
    }
    let amount: bigint;
    try {
      amount =
        typeof input.price === "bigint"
          ? input.price
          : BigInt(String(input.price ?? "").trim());
    } catch {
      return { status: "unresolved" };
    }
    if (amount <= 0n) return { status: "unresolved" };
    const unit = nativeUnitOf(stack);
    return {
      status: "asset",
      amount,
      decimals: unit.decimals,
      unitLabel: unit.symbol,
      identity: "native",
    };
  }
  return deriveListingAskingPrice(input);
}

/**
 * Display FX source. SOL never converts through ETH/USD.
 */
export function toListingAskingDisplaySource(
  asking: ListingAskingPrice,
  chainId: number,
  opts?: { ethUsd1e8?: bigint | null },
): AskingDisplaySource | null {
  const stack = commercialActive(chainId);
  if (stack?.vm === "svm") return null;
  return toAskingDisplaySource(asking, opts);
}

/**
 * Format a settlement amount for listing chrome.
 * SVM native SOL uses the native-amount owner. Any other unit is formatted
 * as given — a non-SOL unit is never labelled SOL.
 */
export function formatListingSettlementAmount(
  chainId: number,
  amount: bigint,
  decimals: number,
  unitLabel: string,
): string {
  const stack = commercialActive(chainId);
  if (stack?.vm === "svm") {
    const unit = nativeUnitOf(stack);
    if (unitLabel === unit.symbol && decimals === unit.decimals) {
      return formatNativeAmountLabeled(amount, unit);
    }
  }
  return formatListingAssetAsking(amount, decimals, unitLabel);
}
