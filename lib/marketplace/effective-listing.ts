import { zeroAddress } from "viem";

import {
  DENOMINATION_KIND,
  type CompensationForm,
  type DenominationKind,
  parseCompensationForm,
  parseDenominationKind,
} from "@/lib/commerce/denomination";
import { normalizeListingFiatCurrency } from "@/lib/marketplace/price-normalize";
import type { OnChainListingRow } from "@/lib/marketplace/parse-on-chain-listing";
import type { CommerceFact } from "@/lib/passport/commerce-fact";
import type { FixedPriceLotDetails } from "@/lib/passport/passport-commerce-facts";
import { CONSIGNMENT_PHASE } from "@/lib/commerce/consignment";
import { isListingRowActive } from "@/lib/marketplace/parse-on-chain-listing";

export type ChainListingRead = "pending" | "success" | "failure";

/** Active listing facts for detail/buy — denomination-aware. Seller and asset are hex or base58. */
export type ActiveEffectiveListing = {
  active: true;
  seller: string;
  price: string;
  denominationKind: DenominationKind;
  asset: string;
  currencyCode: string;
  fiatCurrency: number;
  /** Lot-snapshot platform fee when known; omitted when the chain cannot read it. */
  platformFeeBps?: number;
  /** Listing agent when known. Native / zero means a direct lot. */
  agent?: string;
  floor?: bigint;
  compensationForm?: CompensationForm;
  commissionBps?: number;
};

type PonderListing = {
  active: boolean;
  seller: string;
  price?: string;
  fiatPrice1e8?: string;
  denominationKind?: number;
  asset?: string;
  currencyCode?: string;
  fiatCurrency: number;
  platformFeeBps?: number;
  agent?: string;
};

function activeChainListing(
  row: OnChainListingRow | null,
): ActiveEffectiveListing | null {
  if (!row?.active) return null;
  return {
    active: true,
    seller: row.seller,
    price: String(row.price),
    denominationKind: row.denominationKind,
    asset: row.asset,
    currencyCode: row.currencyCode,
    fiatCurrency: normalizeListingFiatCurrency(row.fiatCurrency),
    ...(row.platformFeeBps != null ? { platformFeeBps: row.platformFeeBps } : {}),
  };
}

function activePonderListing(
  listing: PonderListing | null,
): ActiveEffectiveListing | null {
  if (!listing?.active) return null;
  const denominationKind =
    parseDenominationKind(listing.denominationKind) ??
    (listing.fiatPrice1e8 != null &&
    listing.fiatPrice1e8 !== "0" &&
    listing.price == null
      ? DENOMINATION_KIND.Fiat
      : DENOMINATION_KIND.Asset);
  const price =
    listing.price ??
    (denominationKind === DENOMINATION_KIND.Fiat
      ? (listing.fiatPrice1e8 ?? "0")
      : (listing.fiatPrice1e8 ?? "0"));
  const asset = listing.asset && listing.asset.length > 0 ? listing.asset : zeroAddress;
  return {
    active: true,
    seller: listing.seller,
    price: String(price),
    denominationKind,
    asset,
    currencyCode: listing.currencyCode ?? "",
    fiatCurrency: normalizeListingFiatCurrency(listing.fiatCurrency),
    ...(listing.platformFeeBps != null
      ? { platformFeeBps: listing.platformFeeBps }
      : {}),
    ...(listing.agent != null && listing.agent.length > 0
      ? { agent: listing.agent }
      : {}),
  };
}

/**
 * A successful chain read is authoritative, including an inactive row.
 * Ponder is only a fallback while the chain read is pending or failed.
 */
export function resolveEffectiveListing(
  chainRead: ChainListingRead,
  chainRow: OnChainListingRow | null,
  ponderListing: PonderListing | null,
): ActiveEffectiveListing | null {
  if (chainRead === "success") return activeChainListing(chainRow);
  return activePonderListing(ponderListing);
}

/**
 * SVM lot → listing row. Offered + real seller + positive price is active.
 * Null lot (absent account) is not listed.
 */
export function activeListingFromSvmLot(
  lot: FixedPriceLotDetails,
): ActiveEffectiveListing | null {
  const active = isListingRowActive(
    lot.phase === CONSIGNMENT_PHASE.Offered,
    lot.seller,
    lot.price,
  );
  if (!active) return null;
  return {
    active: true,
    seller: lot.seller,
    price: String(lot.price),
    denominationKind: lot.denominationKind,
    asset: lot.asset,
    currencyCode: lot.currencyCode,
    fiatCurrency: 0,
    platformFeeBps: lot.platformFeeBps,
    agent: lot.agent,
    floor: lot.floor,
    compensationForm: parseCompensationForm(lot.form) ?? undefined,
    commissionBps: lot.commissionBps,
  };
}

export function svmLotListingFromFact(
  fact: CommerceFact<FixedPriceLotDetails | null>,
):
  | { status: "pending" }
  | { status: "refused"; cause: Extract<CommerceFact<unknown>, { status: "refused" }>["cause"] }
  | { status: "known"; listing: ActiveEffectiveListing | null } {
  if (fact.status === "pending") return { status: "pending" };
  if (fact.status === "refused") return { status: "refused", cause: fact.cause };
  if (fact.value == null) return { status: "known", listing: null };
  return { status: "known", listing: activeListingFromSvmLot(fact.value) };
}
