"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";

import { ListingDisplayPrice } from "@/components/marketplace/listing-display-price";
import { EnsWalletLink } from "@/components/ui/ens-wallet-link";
import { usePassportHolder } from "@/hooks/use-passport-holder";
import type { AuctionRow } from "@/lib/auction/map-ponder-auction";
import {
  monoLink,
  serialLabel,
} from "@/lib/design/instrument-classes";
import type { FixedPriceListingDetailProp } from "@/lib/passport/fetch-passport-detail";
import { formatMileage } from "@/lib/passport/format-mileage";
import {
  passportHeldByModeCustody,
  type ModeCustodyHold,
} from "@/lib/passport/passport-holder";
import type { PassportStatus } from "@/lib/types/ponder";

export const PASSPORT_OWNER_CHAIN_PENDING_COPY =
  "Waiting for the chain to answer who owns this passport.";

type Props = {
  tokenId: string;
  listing?: FixedPriceListingDetailProp | null;
  auction?: AuctionRow | null;
  chainId: number;
  holderNamespace: number;
  projectionOwner: string;
  transitActive?: boolean;
  mileageKm?: number | null;
  status: PassportStatus;
  verifier: string;
};

type DataStripCell = {
  key: string;
  label: string;
  value: ReactNode;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function saleSellerAddress(
  listing: FixedPriceListingDetailProp | null | undefined,
  auction: AuctionRow | null | undefined,
): string | null {
  if (listing?.active && listing.seller.trim() !== "") {
    return listing.seller;
  }
  if (
    auction?.active &&
    auction.seller.trim() !== "" &&
    auction.seller !== ZERO_ADDRESS
  ) {
    return auction.seller;
  }
  return null;
}

export function PassportDataStrip({
  tokenId,
  listing,
  auction,
  chainId,
  holderNamespace,
  projectionOwner,
  transitActive = false,
  mileageKm,
  status,
  verifier,
}: Props) {
  const { holder } = usePassportHolder({
    namespace: holderNamespace,
    tokenId,
    projectionOwner,
    transitActive,
  });
  const knownOwner = holder.status === "known" ? holder.owner : null;
  const holdKey =
    knownOwner == null ? null : `${holderNamespace}:${knownOwner}`;
  const [holdSnapshot, setHoldSnapshot] = useState<{
    key: string;
    hold: ModeCustodyHold;
  } | null>(null);

  useEffect(() => {
    if (holdKey == null || knownOwner == null) return;
    let cancelled = false;
    void passportHeldByModeCustody({
      namespace: holderNamespace,
      holder: { status: "known", owner: knownOwner, source: "chain" },
    }).then((next) => {
      if (!cancelled) setHoldSnapshot({ key: holdKey, hold: next });
    });
    return () => {
      cancelled = true;
    };
  }, [holdKey, holderNamespace, knownOwner]);

  const hold =
    holdKey != null && holdSnapshot?.key === holdKey ? holdSnapshot.hold : null;

  const cells = useMemo<DataStripCell[]>(() => {
    const next: DataStripCell[] = [];

    if (listing?.active) {
      next.push({
        key: "price",
        label: "Price",
        value: (
          <ListingDisplayPrice
            facts={{
              chainId,
              price: listing.price,
              denominationKind: listing.denominationKind,
              asset: listing.asset,
              currencyCode: listing.currencyCode,
              fiatCurrency: listing.fiatCurrency,
            }}
          />
        ),
      });
    }

    if (typeof mileageKm === "number" && Number.isFinite(mileageKm)) {
      next.push({
        key: "mileage",
        label: "Mileage",
        value: <p className="font-mono text-sm tabular-nums text-text-primary">{formatMileage(mileageKm)}</p>,
      });
    }

    const hasVerifier =
      status === "VERIFIED" &&
      verifier.trim() &&
      verifier !== ZERO_ADDRESS;
    if (hasVerifier) {
      next.push({
        key: "verifier",
        label: "Verifier",
        value: (
          <EnsWalletLink
            address={verifier}
            href={`/profile/${verifier}`}
            className={`${monoLink} text-fluid-sm tabular-nums text-text-primary`}
          />
        ),
      });
    }

    const seller = saleSellerAddress(listing, auction);
    const saleHolds = hold?.status === "held";
    const chainAnswered = knownOwner != null && hold?.status === "not_held";
    const sellerReady = saleHolds && seller != null;

    if (sellerReady) {
      next.push({
        key: "custody",
        label: "Seller",
        value: (
          <EnsWalletLink
            address={seller}
            href={`/profile/${seller}`}
            className={`${monoLink} text-fluid-sm tabular-nums text-text-primary`}
          />
        ),
      });
    } else if (chainAnswered && knownOwner != null) {
      next.push({
        key: "custody",
        label: "Owner",
        value: (
          <EnsWalletLink
            address={knownOwner}
            href={`/profile/${knownOwner}`}
            className={`${monoLink} text-fluid-sm tabular-nums text-text-primary`}
          />
        ),
      });
    } else {
      next.push({
        key: "custody",
        label: "Owner",
        value: (
          <p className="font-sans text-sm text-text-secondary" role="status">
            {PASSPORT_OWNER_CHAIN_PENDING_COPY}
          </p>
        ),
      });
    }

    return next;
  }, [
    auction,
    chainId,
    hold,
    knownOwner,
    listing,
    mileageKm,
    status,
    verifier,
  ]);

  return (
    <section
      className="flex flex-wrap gap-x-5 gap-y-3 border-y border-dashed border-border-default py-3.5 md:gap-x-8"
      aria-label="Passport quick data strip"
    >
      {cells.map((cell) => (
        <div key={cell.key}>
          <p className={serialLabel}>{cell.label}</p>
          <div className="mt-1">{cell.value}</div>
        </div>
      ))}
    </section>
  );
}
