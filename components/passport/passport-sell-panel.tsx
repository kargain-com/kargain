"use client";

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { AuctionAgentAuthorizationStatus } from "@/components/auction/auction-agent-authorization-status";
import { AuthorizeAuctionAgentDialog } from "@/components/auction/authorize-auction-agent-dialog";
import { CreateAuctionPanel } from "@/components/auction/create-auction-panel";
import { CommercePausedNotice } from "@/components/commerce/commerce-paused-notice";
import { AgentAuthorizationStatus } from "@/components/marketplace/agent-authorization-status";
import { AuthorizeAgentDialog } from "@/components/marketplace/authorize-agent-dialog";
import { TxWriteRefusal } from "@/components/shell/tx-write-refusal";
import { Button } from "@/components/ui/button";
import type { PassportCommerceFactsResult } from "@/hooks/use-passport-commerce-facts";
import { useActiveVerifierFact } from "@/hooks/use-active-verifier-fact";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import { useCommerceModePaused } from "@/hooks/use-commerce-mode-paused";
import { usePassportHolder } from "@/hooks/use-passport-holder";
import { usePassportPresence } from "@/hooks/use-passport-presence";
import {
  AUCTION_REQUIRES_VERIFICATION_HINT,
} from "@/lib/auction/sale-form-copy";
import type { AuctionAgentAuth } from "@/lib/auction/auction-agent";
import {
  mandateHasAgent,
  type MandateSnapshot,
} from "@/lib/commerce/mandate";
import {
  encumbrancePermissionCopy,
  isEncumbrancePermissionAvailable,
} from "@/lib/passport/encumbrance-permission";
import {
  SELL_AUCTION,
  SELL_AUCTION_RUNNER_NOTE,
  SELL_DELEGATE,
  SELL_DESCRIPTION,
  SELL_HEADING,
  SELL_LIST,
} from "@/lib/passport/sell-copy";
import { presenceBlocksWrites } from "@/lib/passport/presence";
import {
  deriveSellSurface,
  sellSurfaceClosedCopy,
} from "@/lib/passport/sell-surface";
import { isSessionHolder } from "@/lib/passport/passport-holder";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import {
  commerceAdmissionCauseCopy,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import type { PassportStatus } from "@/lib/types/ponder";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";
import { txWriteAvailability } from "@/lib/web3/tx-write-availability";

/** EVM-only AuctionAgentAuth shape — refuse to invent hex from SVM base58. */
function ascendingMandateAsAuth(
  mandate: MandateSnapshot,
): AuctionAgentAuth | null {
  if (!isEvmHexAddress(mandate.agent) || !isEvmHexAddress(mandate.asset)) {
    return null;
  }
  return {
    agent: mandate.agent,
    expiry: BigInt(mandate.expiry),
    asset: mandate.asset,
    ownerMinAsset: mandate.floor,
    active: mandate.active,
  };
}

type Props = {
  chainId: number;
  tokenId: string;
  passportOwner: ProtocolOwner;
  passportStatus: PassportStatus;
  /** Ponder usable-copy location — presence input. Defaults to `chainId`. */
  ponderCustodyChain?: number;
  /** Fold incomplete cause from the indexer. */
  custodyUnresolved?: string | null;
  facts: PassportCommerceFactsResult;
  now: number;
};

/**
 * Owner sell group for FixedPrice + Ascending modes (mandate grant / open).
 * Chrome matches Bridge (Level B card + secondary full-width CTAs). Permission
 * is `may(OpenConsignment)` + no live consignment. Ascending self-open
 * additionally requires VERIFIED (mirrors chain); blocked self-open keeps a
 * dimmed Auction CTA with named status copy.
 */
export function PassportSellPanel({
  chainId,
  tokenId,
  passportOwner,
  passportStatus,
  ponderCustodyChain,
  custodyUnresolved,
  facts,
  now,
}: Props) {
  const router = useRouter();
  const { account } = useActiveAccount();
  const writeAvail = txWriteAvailability(account, chainId);
  const address = connectedAddress(account);
  const [fixedPriceDialogOpen, setFixedPriceDialogOpen] = useState(false);
  const [ascendingDialogOpen, setAscendingDialogOpen] = useState(false);

  const tid = BigInt(tokenId);
  const { paused: fixedPricePaused } = useCommerceModePaused({
    mode: "fixedPrice",
    chainId,
  });
  const { paused: ascendingPaused } = useCommerceModePaused({
    mode: "ascending",
    chainId,
  });

  const { holder, refetch: refetchHolder } = usePassportHolder({
    namespace: chainId,
    tokenId,
    projectionOwner: passportOwner,
  });
  const isOwner = isSessionHolder(account, holder, chainId);

  const { isActiveVerifier, refetch: refetchVerifier } = useActiveVerifierFact({
    chainId,
  });
  const listAdmission = useCommerceAdmission("fixed_price_open_direct", chainId);
  const grantAdmission = useCommerceAdmission(
    "fixed_price_grant_mandate",
    chainId,
  );
  const auctionOpenAdmission = useCommerceAdmission(
    "ascending_open_direct",
    chainId,
  );
  const auctionGrantAdmission = useCommerceAdmission(
    "ascending_grant_mandate",
    chainId,
  );

  const { presence, presenceCopy } = usePassportPresence({
    chainId,
    tokenId,
    ponderCustodyChain: ponderCustodyChain ?? chainId,
    custodyUnresolved,
  });
  const locationBlocksWrites = presenceBlocksWrites(presence);

  const surface = deriveSellSurface({
    isOwner,
    hasLiveConsignment: facts.hasLiveConsignment,
    fixedPriceConfigured: facts.fixedPrice.configured,
    ascendingConfigured: facts.ascending.configured,
    openConsignmentPermission: facts.openConsignmentPermission,
    isActiveVerifier:
      isActiveVerifier === undefined ? undefined : isActiveVerifier === true,
    passportStatus,
    fixedPriceMandate: facts.fixedPrice.mandate,
    ascendingMandate: facts.ascending.mandate,
    now,
  });

  const refetch = () => {
    facts.refetch();
    refetchHolder();
    void refetchVerifier();
  };

  // Sell needs a write-capable session — name the family, never vanish.
  if (!writeAvail.available) {
    return (
      <section className="space-y-3 rounded-md border border-border-default bg-bg-card p-4">
        <h2 className="font-sans text-base font-medium text-text-primary">
          {SELL_HEADING}
        </h2>
        <TxWriteRefusal
          refusal={writeAvail}
          disconnectedTitle="Connect your wallet to list or authorize a sale."
        />
      </section>
    );
  }

  if (!isOwner) return null;

  // Location gap blocks every sell write — named cause, not an empty card.
  if (locationBlocksWrites) {
    return (
      <section className="space-y-3 rounded-md border border-border-default bg-bg-card p-4">
        <h2 className="font-sans text-base font-medium text-text-primary">
          {SELL_HEADING}
        </h2>
        <p className="font-sans text-sm text-text-secondary" role="status">
          {presenceCopy}
        </p>
      </section>
    );
  }

  const fixedMandate =
    facts.fixedPrice.mandate.status === "known"
      ? facts.fixedPrice.mandate.value
      : null;
  const ascendingMandate =
    facts.ascending.mandate.status === "known"
      ? facts.ascending.mandate.value
      : null;
  const anyVisible =
    surface.showFixedPriceOpen ||
    surface.showFixedPriceGrant ||
    surface.showFixedPriceMandateCard ||
    surface.ascendingSelfOpen != null ||
    surface.showAscendingGrant ||
    surface.showAscendingMandateCard ||
    surface.showAscendingRunnerNote;

  if (!anyVisible) {
    const openGate = facts.openConsignmentPermission;
    if (openGate.status === "blocked") {
      if (
        openGate.cause !== "reads_unresolved" ||
        facts.fixedPrice.configured ||
        facts.ascending.configured
      ) {
        return (
          <p className="text-sm text-text-secondary">
            {encumbrancePermissionCopy(openGate, "openConsignment")}
          </p>
        );
      }
    }
    if (surface.closedCause != null) {
      return (
        <p className="text-sm text-text-secondary">
          {sellSurfaceClosedCopy(surface.closedCause)}
        </p>
      );
    }
    if (!facts.fixedPrice.configured && !facts.ascending.configured) {
      return (
        <p className="text-sm text-text-secondary">
          Commerce modes are not deployed on this network yet.
        </p>
      );
    }
    return null;
  }

  const canOpen =
    isEncumbrancePermissionAvailable(facts.openConsignmentPermission) &&
    facts.hasLiveConsignment.status === "known" &&
    !facts.hasLiveConsignment.value;

  const selfOpen = surface.ascendingSelfOpen;
  const fixedPriceLiveKnownTrue =
    facts.fixedPrice.live.status === "known" && facts.fixedPrice.live.value;

  return (
    <section className="space-y-3 rounded-md border border-border-default bg-bg-card p-4">
      <h2 className="font-sans text-base font-medium text-text-primary">
        {SELL_HEADING}
      </h2>
      <p className="font-sans text-sm text-text-secondary">{SELL_DESCRIPTION}</p>

      {fixedPricePaused === true || ascendingPaused === true ? (
        <CommercePausedNotice />
      ) : null}

      {surface.showFixedPriceOpen && fixedPricePaused !== true ? (
        isCommerceAdmissionAvailable(listAdmission) ? (
          <Button
            type="button"
            variant="secondary"
            className="w-full cursor-default"
            onClick={() => {
              router.push(`/marketplace/${tokenId}/edit?chain=${chainId}`);
            }}
          >
            {SELL_LIST}
          </Button>
        ) : isCommerceAdmissionRefusal(listAdmission) ? (
          <>
            <p className="font-sans text-sm text-text-secondary" role="status">
              {commerceAdmissionCauseCopy(listAdmission)}
            </p>
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled
              aria-disabled="true"
            >
              {SELL_LIST}
            </Button>
          </>
        ) : null
      ) : null}

      {surface.showFixedPriceMandateCard &&
      fixedMandate &&
      mandateHasAgent(fixedMandate) ? (
        <AgentAuthorizationStatus
          chainId={chainId}
          tokenId={tokenId}
          mandate={fixedMandate}
          listingActive={fixedPriceLiveKnownTrue}
          onChanged={refetch}
        />
      ) : null}

      {surface.showFixedPriceGrant ? (
        isCommerceAdmissionAvailable(grantAdmission) ? (
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={() => setFixedPriceDialogOpen(true)}
          >
            {SELL_DELEGATE}
          </Button>
        ) : isCommerceAdmissionRefusal(grantAdmission) ? (
          <>
            <p className="font-sans text-sm text-text-secondary" role="status">
              {commerceAdmissionCauseCopy(grantAdmission)}
            </p>
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled
              aria-disabled="true"
            >
              {SELL_DELEGATE}
            </Button>
          </>
        ) : null
      ) : null}

      {surface.showAscendingRunnerNote &&
      isCommerceAdmissionAvailable(auctionGrantAdmission) ? (
        <p className="font-sans text-sm text-text-secondary">
          {SELL_AUCTION_RUNNER_NOTE}
        </p>
      ) : null}

      {selfOpen != null && isCommerceAdmissionRefusal(auctionOpenAdmission) ? (
        <p className="font-sans text-sm text-text-secondary" role="status">
          {commerceAdmissionCauseCopy(auctionOpenAdmission)}
        </p>
      ) : null}

      {selfOpen?.status === "blocked" &&
      isCommerceAdmissionAvailable(auctionOpenAdmission) ? (
        <p className="font-sans text-sm text-text-secondary" role="status">
          {AUCTION_REQUIRES_VERIFICATION_HINT}
        </p>
      ) : null}

      {surface.showAscendingMandateCard &&
      ascendingMandate &&
      mandateHasAgent(ascendingMandate) &&
      ascendingMandateAsAuth(ascendingMandate) != null ? (
        <AuctionAgentAuthorizationStatus
          authorization={ascendingMandateAsAuth(ascendingMandate)!}
          chainId={chainId}
          now={now}
          onManage={() => setAscendingDialogOpen(true)}
        />
      ) : null}

      {selfOpen?.status === "available" &&
      isCommerceAdmissionAvailable(auctionOpenAdmission) ? (
        <CreateAuctionPanel
          chainId={chainId}
          tokenId={tokenId}
          canOpen={canOpen}
          isOwner
          isActiveVerifier={isActiveVerifier === true}
        />
      ) : null}

      {selfOpen != null && isCommerceAdmissionRefusal(auctionOpenAdmission) ? (
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled
          aria-disabled="true"
        >
          {SELL_AUCTION}
        </Button>
      ) : null}

      {selfOpen?.status === "blocked" &&
      isCommerceAdmissionAvailable(auctionOpenAdmission) ? (
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled
          aria-disabled="true"
        >
          {SELL_AUCTION}
        </Button>
      ) : null}

      {surface.showAscendingGrant &&
      isCommerceAdmissionRefusal(auctionGrantAdmission) ? (
        <>
          <p className="font-sans text-sm text-text-secondary" role="status">
            {commerceAdmissionCauseCopy(auctionGrantAdmission)}
          </p>
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            disabled
            aria-disabled="true"
          >
            {SELL_AUCTION}
          </Button>
        </>
      ) : null}

      {surface.showAscendingGrant &&
      isCommerceAdmissionAvailable(auctionGrantAdmission) ? (
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          onClick={() => setAscendingDialogOpen(true)}
        >
          {SELL_AUCTION}
        </Button>
      ) : null}

      <AuthorizeAgentDialog
        chainId={chainId}
        tokenId={tokenId}
        open={
          fixedPriceDialogOpen && isCommerceAdmissionAvailable(grantAdmission)
        }
        onOpenChange={setFixedPriceDialogOpen}
        onAuthorized={refetch}
      />
      <AuthorizeAuctionAgentDialog
        chainId={chainId}
        tokenId={tokenId}
        open={
          ascendingDialogOpen &&
          isCommerceAdmissionAvailable(auctionGrantAdmission)
        }
        onOpenChange={setAscendingDialogOpen}
        onAuthorized={refetch}
      />
    </section>
  );
}
