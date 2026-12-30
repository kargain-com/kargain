/**
 * Seller share of a direct (non-agent) fixed-price lot.
 * Direct split: platform = ⌊price · feeBps / 10_000⌋; seller = price − platform.
 * When the lot fee cannot be read, the chrome labels the asking amount as
 * before fees — never invent a live mode fee as the snapshot.
 */

const BPS_DENOM = 10_000n;

export type SellerShare =
  | { readonly status: "known"; readonly amount: bigint }
  | { readonly status: "before_fees"; readonly amount: bigint };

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

export const SELLER_RECEIVES_AFTER_FEES =
  "Seller receives is after the platform fee snapshotted when the sale opened.";

export const SELLER_RECEIVES_BEFORE_FEES =
  "Seller receives is the asking price before fees.";
