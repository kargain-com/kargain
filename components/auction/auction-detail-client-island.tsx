"use client";

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";

import { useReadContract } from "wagmi";
import { erc20Abi } from "viem";

import { AgentCreateAuctionPanel } from "@/components/auction/agent-create-auction-panel";
import { AuctionBidHistory } from "@/components/auction/auction-bid-history";
import { AuctionBidPanel } from "@/components/auction/auction-bid-panel";
import { AuctionCancelPanel } from "@/components/auction/auction-cancel-panel";
import { AuctionFinalizePanel } from "@/components/auction/auction-finalize-panel";
import { AuctionReadoutPanel } from "@/components/auction/auction-readout-panel";
import { AuctionReturnAdvisory } from "@/components/auction/auction-return-advisory";
import { AuctionSettlementPanel } from "@/components/auction/auction-settlement-panel";
import { OwnerLowerFloorPanel } from "@/components/commerce/owner-lower-floor-panel";
import { OwnerRecallPanel } from "@/components/commerce/owner-recall-panel";
import { StatusToast } from "@/components/ui/status-toast";
import { useAuctionBids } from "@/hooks/use-auction-bids";
import type { useAuctionDetail } from "@/hooks/use-auction-detail";
import { useAuctionLiveSignals } from "@/hooks/use-auction-live-signals";
import { useAuctionLotState } from "@/hooks/use-auction-lot-state";
import { useMandate } from "@/hooks/use-mandate";
import { usePassportPresence } from "@/hooks/use-passport-presence";
import { auctionBlocksListingCommerce } from "@/lib/auction/map-ponder-auction";
import { addressesMatch, isZeroAddress } from "@/lib/commerce/consignment";
import { DENOMINATION_KIND } from "@/lib/commerce/denomination";
import { floorDisplayUnits } from "@/lib/commerce/floor-display";
import { canAgentOpenFromMandate } from "@/lib/commerce/mandate";
import { auctionLotStateCopy } from "@/lib/auction/auction-lot-state";
import { presenceBlocksWrites } from "@/lib/passport/presence";
import { commercialActive, nativeUnitOf } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { erc20DecimalsQueryEnabled } from "@/lib/web3/evm-wagmi-chrome";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";

type AuctionDetailController = ReturnType<typeof useAuctionDetail>;

type Props = {
  chainId: number;
  tokenId: string;
  passportOwner: ProtocolOwner;
  /** `may(tokenId, OpenConsignment)` — fail closed while unresolved. */
  canOpenConsignment: boolean;
  /**
   * Fixed-price consignment live (or unread — fail-closed).
   * Blocks create/authorize; suppresses “Checking auction…” flash.
   */
  listingBlocksAuction: boolean;
  ponderCustodyChain?: number;
  custodyUnresolved?: string | null;
  /** Shared detail from PassportCommerce (single fetch). */
  detail: AuctionDetailController;
};

/**
 * Lot commerce island for auctions (D3). Mount when auction is active / hold / ended,
 * or when owner/agent may authorize or create.
 */
export function AuctionDetailClientIsland({
  chainId,
  tokenId,
  passportOwner,
  canOpenConsignment,
  listingBlocksAuction,
  ponderCustodyChain,
  custodyUnresolved,
  detail,
}: Props) {
  const { account } = useActiveAccount();
  const address = connectedAddress(account);
  const { state: auctionLotState } = useAuctionLotState({
    chainId,
    tokenId,
    ponderHasAuction: Boolean(detail.auction),
  });

  const { presence, presenceCopy } = usePassportPresence({
    chainId,
    tokenId,
    ponderCustodyChain: ponderCustodyChain ?? chainId,
    custodyUnresolved,
  });
  const locationBlocksWrites = presenceBlocksWrites(presence);

  const auction = detail.auction;
  const uiState = detail.uiState;

  const liveSignals = useAuctionLiveSignals({
    chainId,
    tokenId,
    endsAt: auction?.endsAt ?? 0n,
    startedAt: auction?.startedAt ?? 0n,
    highestBidder: auction?.highestBidder ?? null,
    highestBid: auction?.highestBid ?? 0n,
    assetLabel: auction?.assetLabel ?? "ETH",
    uiState,
    wallet: address,
    extensionWindow: detail.extensionWindow,
    enabled: Boolean(
      auction &&
        (uiState === "S1" || uiState === "S3" || uiState === "S4"),
    ),
  });

  const noBlockingAuction =
    !auctionBlocksListingCommerce(uiState, auction?.active ?? false) &&
    !(auction?.active);

  const isOwner = addressesMatch(passportOwner, address);

  /** On-demand mandate read for the agent CTA (not part of the lot batch). */
  const { mandate } = useMandate({
    mode: "ascending",
    chainId,
    tokenId,
    enabled: Boolean(
      address && noBlockingAuction && !listingBlocksAuction && canOpenConsignment,
    ),
  });

  // Mandate match already requires a connected EVM agent address.
  const showAgentCreate =
    canAgentOpenFromMandate({
      mandate,
      agentAddress: address,
      nowSeconds: detail.now,
    }) &&
    noBlockingAuction &&
    !listingBlocksAuction &&
    canOpenConsignment;

  const showLiveCommerce =
    auction &&
    (uiState === "S1" ||
      uiState === "S3" ||
      uiState === "S4" ||
      uiState === "S5" ||
      uiState === "SETTLED" ||
      uiState === "S8" ||
      uiState === "S9");

  const preStart = Boolean(auction && auction.startedAt === 0n);
  const returnAt = auction?.returnRequestedAt ?? 0n;
  const showReturnAdvisory =
    Boolean(showLiveCommerce && preStart && returnAt > 0n);
  const hasAgent = Boolean(auction?.agent && !isZeroAddress(auction.agent));
  const showOwnerReturn = Boolean(
    showLiveCommerce && isOwner && preStart && hasAgent,
  );
  const liveOfferedOrBidding =
    uiState === "S1" || uiState === "S3" || uiState === "S4";
  const assetAddr = auction?.asset ?? "";
  const needsErc20Decimals =
    showLiveCommerce &&
    isOwner &&
    hasAgent &&
    liveOfferedOrBidding &&
    Boolean(assetAddr) &&
    !isZeroAddress(assetAddr);
  const wagmiChain = evmWagmiChain(chainId);
  const { data: erc20Decimals } = useReadContract({
    address: assetAddr as `0x${string}`,
    abi: erc20Abi,
    functionName: "decimals",
    chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
    query: {
      enabled: erc20DecimalsQueryEnabled(needsErc20Decimals, wagmiChain),
    },
  });
  const stack = commercialActive(chainId);
  const floorUnits = floorDisplayUnits({
    denominationKind: DENOMINATION_KIND.Asset,
    asset: assetAddr,
    erc20Decimals:
      typeof erc20Decimals === "number" ? erc20Decimals : undefined,
    nativeUnit: stack ? nativeUnitOf(stack) : null,
    assetLabel: auction?.assetLabel ?? "ETH",
  });
  const showOwnerFloor = Boolean(
    showLiveCommerce &&
      isOwner &&
      hasAgent &&
      liveOfferedOrBidding &&
      detail.compensationForm != null &&
      floorUnits != null,
  );

  const bids = useAuctionBids({
    tokenId,
    auctionCreatedAt: auction?.createdAt ?? 0n,
    uiState,
    enabled: Boolean(auction && showLiveCommerce),
  });

  if (auctionLotState.status === "mode_absent") {
    return (
      <p
        className="rounded-md border border-border-default bg-bg-surface p-4 text-sm text-text-secondary"
        role="status"
      >
        {auctionLotStateCopy(auctionLotState)}
      </p>
    );
  }

  if (!showLiveCommerce && !showAgentCreate) {
    // Listed (or isListed unread): create impossible — do not flash checking UI over Manage listing.
    if (listingBlocksAuction) return null;
    if (auctionLotState.status === "pending") {
      return (
        <p className="rounded-md border border-border-default bg-bg-surface p-4 text-sm text-text-secondary">
          {auctionLotStateCopy(auctionLotState)}
        </p>
      );
    }
    const unreadCopy = auctionLotStateCopy(auctionLotState);
    if (unreadCopy) {
      return (
        <p
          className="rounded-md border border-border-default bg-bg-surface p-4 text-sm text-text-secondary"
          role="status"
        >
          {unreadCopy}
        </p>
      );
    }
    return null;
  }

  return (
    <div className="space-y-4">
      {locationBlocksWrites && (
        <p
          className="rounded-md border border-border-default bg-bg-surface p-4 font-sans text-sm text-text-secondary"
          role="status"
        >
          {presenceCopy}
        </p>
      )}

      {showLiveCommerce && auction && (
        <>
          {showReturnAdvisory && (
            <AuctionReturnAdvisory returnRequestedAt={returnAt} />
          )}

          <StatusToast
            message={liveSignals.outbidToast}
            onClear={liveSignals.clearOutbidToast}
          />

          <AuctionReadoutPanel
            auction={auction}
            uiState={uiState}
            now={detail.now}
            minIncrementBps={detail.minIncrementBps}
            extensionFlash={liveSignals.extensionFlash}
          />

          {!locationBlocksWrites &&
            (uiState === "S1" || uiState === "S3" || uiState === "S4") && (
            <AuctionBidPanel
              chainId={chainId}
              tokenId={tokenId}
              auction={auction}
              uiState={uiState}
              minIncrementBps={detail.minIncrementBps}
              paused={detail.paused}
              extensionWindow={detail.extensionWindow}
              extensionFlash={liveSignals.extensionFlash}
              protectionWindowSec={
                detail.protectionWindow != null
                  ? Number(detail.protectionWindow)
                  : null
              }
            />
          )}

          {!locationBlocksWrites && uiState === "S1" && (
            <AuctionCancelPanel
              chainId={chainId}
              tokenId={tokenId}
              auction={auction}
            />
          )}

          {!locationBlocksWrites && showOwnerFloor && floorUnits && detail.compensationForm != null && (
            <OwnerLowerFloorPanel
              mode="ascending"
              chainId={chainId}
              tokenId={tokenId}
              live={true}
              isPassportOwner={isOwner}
              snapshotFloor={detail.floor}
              floorDecimals={floorUnits.decimals}
              floorUnitLabel={floorUnits.unitLabel}
              compensationForm={detail.compensationForm}
              onChanged={detail.refetch}
            />
          )}

          {!locationBlocksWrites && showOwnerReturn && (
            <OwnerRecallPanel
              mode="ascending"
              chainId={chainId}
              tokenId={tokenId}
              recallRequestedAt={returnAt}
              hasAgent={hasAgent}
              onChanged={detail.refetch}
            />
          )}

          {!locationBlocksWrites && uiState === "S5" && (
            <AuctionFinalizePanel
              chainId={chainId}
              tokenId={tokenId}
              auction={auction}
              protectionWindowSec={
                detail.protectionWindow != null
                  ? Number(detail.protectionWindow)
                  : null
              }
            />
          )}

          {!locationBlocksWrites &&
            (uiState === "SETTLED" ||
            uiState === "S8" ||
            uiState === "S9") && (
            <AuctionSettlementPanel
              chainId={chainId}
              tokenId={tokenId}
              auction={auction}
              hold={detail.holdSnapshot}
              challenge={detail.challenge}
              now={detail.now}
              challengeBond={detail.challengeBond}
              passportTokenOwner={detail.passportTokenOwner}
              auctionUiState={uiState as "SETTLED" | "S8" | "S9"}
            />
          )}

          <AuctionBidHistory
            bids={bids.bids}
            assetLabel={auction.assetLabel}
            chainId={chainId}
          />
        </>
      )}

      {!locationBlocksWrites && showAgentCreate && (
        <AgentCreateAuctionPanel chainId={chainId} tokenId={tokenId} />
      )}

    </div>
  );
}
