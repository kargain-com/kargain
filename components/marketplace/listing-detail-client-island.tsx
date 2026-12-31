"use client";

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";

import { CircleCheckIcon } from "@/components/ui/icons";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useReadContract } from "wagmi";
import { erc20Abi } from "viem";

import { OwnerLowerFloorPanel } from "@/components/commerce/owner-lower-floor-panel";
import { ListingAgentBuyerAttribution } from "@/components/marketplace/listing-agent-buyer-attribution";
import { ListingBuyPanel } from "@/components/marketplace/listing-buy-panel";
import { ListingMakeOfferButton } from "@/components/marketplace/listing-make-offer-button";
import { ListingOffersPanel } from "@/components/marketplace/listing-offers-panel";
import { OwnerRecallPanel } from "@/components/commerce/owner-recall-panel";
import { SellerContactButton } from "@/components/marketplace/seller-contact-button";
import { SellerMessagingBanner } from "@/components/marketplace/seller-messaging-banner";
import { Button } from "@/components/ui/button";
import { useListingState } from "@/hooks/use-listing-state";
import { usePassportPresence } from "@/hooks/use-passport-presence";
import {
  commerceConfirmedLabel,
  commerceConfirmedPanel,
} from "@/lib/design/instrument-classes";
import { DENOMINATION_KIND } from "@/lib/commerce/denomination";
import { floorDisplayUnits } from "@/lib/commerce/floor-display";
import { hasCommerceMode } from "@/lib/commerce/mode";
import { isZeroAddress } from "@/lib/commerce/consignment";
import { effectiveRecallRequestedAt } from "@/lib/commerce/recall";
import { resolveSettlementAssetMeta } from "@/lib/commerce/settlement-asset-meta";
import {
  listingStateCopy,
  listingStateListedDetails,
} from "@/lib/marketplace/listing-state";
import { hasListingAgent } from "@/lib/marketplace/listing-agent";
import {
  listingPageViewer,
  listingPassportBlocks,
} from "@/lib/marketplace/listing-page-blocks";
import { attestedPubkeyForAddress } from "@/lib/nostr/resolve-attested-profile";
import { getNostrPool } from "@/lib/nostr/nostr-client";
import { usePassportHolder } from "@/hooks/use-passport-holder";
import {
  isOnChainNftOwner,
  isPassportHolderFromFact,
  passportHolderOwnerAddress,
} from "@/lib/passport/passport-holder";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { presenceBlocksWrites } from "@/lib/passport/presence";
import { commercialActive, nativeUnitOf } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { erc20DecimalsQueryEnabled } from "@/lib/web3/evm-wagmi-chrome";
import type { PassportStatus } from "@/lib/types/ponder";
import { DELIST_BEFORE_AUCTION_HINT } from "@/lib/auction/sale-form-copy";
import type { FixedPriceListingDetailProp } from "@/lib/passport/fetch-passport-detail";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";
import type { VinCheck } from "@/lib/passport/vin-check";

type Props = {
  chainId: number;
  tokenId: string;
  listing: FixedPriceListingDetailProp | null;
  /** Ponder / entity passport owner (hex or base58). */
  passportOwner: ProtocolOwner;
  passportStatus: PassportStatus;
  ponderCustodyChain?: number;
  custodyUnresolved?: string | null;
  vinCheck: VinCheck;
  hadDispute: boolean;
};

function formatChainTimestamp(value: string | number | undefined): string {
  const sec = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(sec) || sec <= 0) return "";
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(sec * 1000));
}

export function ListingDetailClientIsland({
  chainId,
  tokenId,
  listing,
  passportOwner,
  passportStatus,
  ponderCustodyChain,
  custodyUnresolved,
  vinCheck,
  hadDispute,
}: Props) {
  const { account } = useActiveAccount();
  const address = connectedAddress(account);
  const [sellerNostrState, setSellerNostrState] = useState<{
    seller: string;
    pubkey: string | null;
  } | null>(null);

  const { presence, presenceCopy } = usePassportPresence({
    chainId,
    tokenId,
    ponderCustodyChain: ponderCustodyChain ?? chainId,
    custodyUnresolved,
  });
  const locationBlocksWrites = presenceBlocksWrites(presence);

  const { holder: passportHolder, refetch: refetchHolder } = usePassportHolder({
    namespace: chainId,
    tokenId,
    projectionOwner: passportOwner,
  });
  const effectiveOwner = passportHolderOwnerAddress(passportHolder);

  const { state: listingState, commerce, paused } = useListingState({
    chainId,
    tokenId,
    ponderListing: listing,
  });

  const directPaymentNote = commerce.settlementNote;
  const hasDirectPayment = directPaymentNote.length > 0;

  const chainAgent =
    commerce.agent && !isZeroAddress(commerce.agent) ? commerce.agent : undefined;

  const refetchChainReads = useCallback(() => {
    refetchHolder();
    void commerce.refetch();
  }, [refetchHolder, commerce]);

  const effectiveListing = listingStateListedDetails(listingState);
  const listingActive = effectiveListing != null;
  const listingSeller = effectiveListing?.seller;
  const sellerNostrPubkey =
    listingSeller == null
      ? null
      : sellerNostrState?.seller === listingSeller
        ? sellerNostrState.pubkey
        : null;

  const externalPaymentConfirmed = Boolean(
    listing?.externalPaymentConfirmedAt != null &&
      String(listing.externalPaymentConfirmedAt) !== "0",
  );

  const contactPeer: `0x${string}` | undefined = (() => {
    const peer = listingActive ? listingSeller : effectiveOwner;
    if (peer == null || !isEvmHexAddress(peer)) return undefined;
    return peer;
  })();

  const isSeller = Boolean(
    listingActive && isOnChainNftOwner(address, listingSeller, chainId),
  );

  const agentAddress = chainAgent ?? effectiveListing?.agent ?? listing?.agent;
  const listingHasAgent = hasListingAgent(agentAddress);

  const isAgent = Boolean(
    listingHasAgent && isOnChainNftOwner(address, agentAddress, chainId),
  );

  const isOwner = isOnChainNftOwner(address, effectiveOwner, chainId);

  useEffect(() => {
    if (!listingSeller || !isEvmHexAddress(listingSeller)) return;
    const seller = listingSeller;
    let cancelled = false;
    void attestedPubkeyForAddress(seller, { pool: getNostrPool() }).then((pubkey) => {
      if (!cancelled) setSellerNostrState({ seller, pubkey });
    });
    return () => {
      cancelled = true;
    };
  }, [listingSeller]);

  const holder = isPassportHolderFromFact({
    account,
    holder: passportHolder,
    namespace: chainId,
    listingActive,
    listingSeller,
  });

  const canManageListing = Boolean(address && listingActive && isSeller);

  const showRecallFlow = Boolean(isOwner && listingActive && listingHasAgent);
  const recallRequestedAt = effectiveRecallRequestedAt(
    listing?.returnRequestedAt,
    commerce.recallRequestedAt,
  );

  const needsErc20Decimals =
    showRecallFlow &&
    commerce.denominationKind === DENOMINATION_KIND.Asset &&
    Boolean(commerce.asset) &&
    !isZeroAddress(commerce.asset);
  const wagmiChain = evmWagmiChain(chainId);
  const { data: erc20Decimals } = useReadContract({
    address: commerce.asset,
    abi: erc20Abi,
    functionName: "decimals",
    chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
    query: {
      enabled: erc20DecimalsQueryEnabled(needsErc20Decimals, wagmiChain),
    },
  });
  const stack = commercialActive(chainId);
  const floorUnits = floorDisplayUnits({
    denominationKind: commerce.denominationKind,
    currencyCode: commerce.currencyCode,
    asset: commerce.asset,
    erc20Decimals:
      typeof erc20Decimals === "number" ? erc20Decimals : undefined,
    nativeUnit: stack ? nativeUnitOf(stack) : null,
    assetLabel: resolveSettlementAssetMeta({
      chainId,
      asset: commerce.asset,
    }).label,
  });
  const showOwnerFloor = Boolean(
    showRecallFlow &&
      commerce.compensationForm != null &&
      floorUnits != null,
  );

  const editHref = `/marketplace/${tokenId}/edit?chain=${chainId}`;
  const showDelistBeforeAuctionHint = Boolean(
    listingActive && isSeller && hasCommerceMode("ascending", chainId),
  );

  const externalPaymentDate = formatChainTimestamp(listing?.externalPaymentConfirmedAt);

  const viewer = listingPageViewer({ account, chainId, isSeller });
  const blocks = listingPassportBlocks({
    listingActive,
    viewer,
    paused: paused === true,
    hasDirectPayment,
    listingHasAgent,
    locationBlocksWrites,
    isOwner,
    canManageListing,
    showOwnerFloor: Boolean(
      showOwnerFloor && floorUnits && commerce.compensationForm != null,
    ),
    showRecallFlow,
    showDelistBeforeAuctionHint,
    messageSeller: Boolean(contactPeer && !holder && !isSeller),
    offers: Boolean(
      !locationBlocksWrites &&
        listingActive &&
        hasDirectPayment &&
        (isSeller || isAgent) &&
        sellerNostrPubkey,
    ),
    agentAttribution: Boolean(
      listingActive &&
        listingHasAgent &&
        agentAddress &&
        isEvmHexAddress(agentAddress),
    ),
    makeOffer: Boolean(
      !locationBlocksWrites &&
        listingActive &&
        hasDirectPayment &&
        listingSeller &&
        isEvmHexAddress(listingSeller),
    ),
  });

  return (
    <div className="space-y-6">
      {locationBlocksWrites && (
        <p className="rounded-md border border-border-default bg-bg-surface p-4 font-sans text-sm text-text-secondary" role="status">
          {presenceCopy}
        </p>
      )}

      {(blocks.buy !== "absent" || blocks.sellerCopy !== "absent") &&
      effectiveListing ? (
        <ListingBuyPanel
          chainId={chainId}
          tokenId={tokenId}
          listing={effectiveListing}
          passportStatus={passportStatus}
          vinCheck={vinCheck}
          hadDispute={hadDispute}
          directPaymentNote={directPaymentNote}
          paused={paused}
        />
      ) : (
        <p className="rounded-md border border-border-default bg-bg-surface p-4 text-sm text-text-secondary">
          {listingStateCopy(listingState)}
        </p>
      )}

      {!listingActive && externalPaymentConfirmed && (
        <div className={commerceConfirmedPanel} role="status">
          <div className="flex gap-3">
            <div className="shrink-0 text-status-success mt-0.5">
              <CircleCheckIcon size={20} aria-hidden />
            </div>
            <div className="flex flex-col gap-1">
              <p className={commerceConfirmedLabel}>Payment confirmed</p>
              <p className="font-sans text-sm text-text-secondary">
                {externalPaymentDate ? (
                  <>
                    Payment received externally on{" "}
                    <span className="font-mono tabular-nums">{externalPaymentDate}</span>.
                  </>
                ) : (
                  "Payment received externally."
                )}
              </p>
            </div>
          </div>
        </div>
      )}

      {blocks.makeOffer === "present" && listingSeller && isEvmHexAddress(listingSeller) ? (
        <ListingMakeOfferButton
          tokenId={tokenId}
          sellerAddress={listingSeller}
          sellerNostrPubkey={sellerNostrPubkey}
          agentAddress={agentAddress}
        />
      ) : null}

      {blocks.agent === "present" && agentAddress && isEvmHexAddress(agentAddress) ? (
        <ListingAgentBuyerAttribution
          agentAddress={agentAddress}
          chainId={chainId}
        />
      ) : null}

      {blocks.sellerMessaging === "present" ? <SellerMessagingBanner /> : null}

      {blocks.offers === "present" && sellerNostrPubkey ? (
          <ListingOffersPanel
            chainId={chainId}
            tokenId={tokenId}
            sellerNostrPubkey={sellerNostrPubkey}
            hasDirectPayment={hasDirectPayment}
          />
      ) : null}

      {blocks.floor === "present" && floorUnits && commerce.compensationForm != null ? (
        <OwnerLowerFloorPanel
          mode="fixedPrice"
          chainId={chainId}
          tokenId={tokenId}
          live={listingActive}
          isPassportOwner={isOwner}
          snapshotFloor={commerce.floor}
          floorDecimals={floorUnits.decimals}
          floorUnitLabel={floorUnits.unitLabel}
          compensationForm={commerce.compensationForm}
          onChanged={refetchChainReads}
        />
      ) : null}

      {blocks.recall === "present" ? (
        <OwnerRecallPanel
          mode="fixedPrice"
          chainId={chainId}
          tokenId={tokenId}
          recallRequestedAt={recallRequestedAt}
          hasAgent={listingHasAgent}
          onChanged={refetchChainReads}
        />
      ) : null}

      {blocks.manage === "present" ? (
        <div className="space-y-2">
          {blocks.auctionHint === "present" ? (
            <p className="font-sans text-sm text-text-secondary" role="status">
              {DELIST_BEFORE_AUCTION_HINT}
            </p>
          ) : null}
          <Button asChild variant="secondary" className="w-full">
            <Link href={editHref}>Manage listing</Link>
          </Button>
        </div>
      ) : null}

      {blocks.messageSeller === "present" && contactPeer ? (
        <div className="flex flex-wrap gap-2">
          {/* Entry point stays visible — the button names its own session cause. */}
          <SellerContactButton
            peerAddress={contactPeer}
            label="Message seller"
            listingTokenId={listingActive ? tokenId : null}
          />
        </div>
      ) : null}
    </div>
  );
}
