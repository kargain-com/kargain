"use client";

import { useActiveAccount, connectedAddress, evmSwitchChainAvailability } from "@/hooks/use-active-account";
import { useOpenFixedPriceConsignment } from "@/hooks/use-open-fixed-price-consignment";
import { useFixedPriceOwnerWithdraw } from "@/hooks/use-fixed-price-owner-withdraw";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { parseUnits, stringToHex } from "viem";

import { ListingDisplayPrice } from "@/components/marketplace/listing-display-price";
import { ListingSellerSettlementPanel } from "@/components/marketplace/listing-seller-settlement-panel";
import { CommercePausedNotice } from "@/components/commerce/commerce-paused-notice";
import { SellerMessagingBanner } from "@/components/marketplace/seller-messaging-banner";
import { Button } from "@/components/ui/button";
import { PassportIdLabel } from "@/components/passport/passport-id-label";
import { TxWriteRefusal } from "@/components/shell/tx-write-refusal";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { useOpenableTerms } from "@/hooks/use-openable-terms";
import { useListingState } from "@/hooks/use-listing-state";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import {
  commerceAdmissionEvmPacked,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import { CommerceWriteRefusal } from "@/components/shell/commerce-write-refusal";
import { useCommerceModeApproval } from "@/hooks/use-commerce-mode-approval";
import { ZERO_ADDRESS } from "@/lib/commerce/consignment";
import {
  DENOMINATION_KIND,
  ZERO_CURRENCY_CODE,
  type DenominationKind,
  encodeCurrencyCode,
} from "@/lib/commerce/denomination";
import { resolveCommerceMode } from "@/lib/commerce/mode";
import { FIAT_TOKEN_FEED_REQUIRED_REASON } from "@/lib/commerce/openable-terms";
import {
  listingStateCopy,
  listingStateIsNotListed,
  listingStateListedDetails,
} from "@/lib/marketplace/listing-state";
import { listingManageBlocks } from "@/lib/marketplace/listing-page-blocks";
import { SVM_MESSAGING_UNAVAILABLE } from "@/lib/messaging/snapshot-ui";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import {
  AUCTION_REQUIRES_VERIFICATION_HINT,
  DELIST_BEFORE_AUCTION_HINT,
} from "@/lib/auction/sale-form-copy";
import {
  FixedPriceConsignmentAbi,
} from "@/lib/contracts/abis.generated";
import { usePassportHolder } from "@/hooks/use-passport-holder";
import {
  isOnChainNftOwner,
  passportHolderOwnerAddress,
} from "@/lib/passport/passport-holder";
import type { PassportStatus } from "@/lib/types/ponder";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import { commercialActive } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { commercialNetworkLabel } from "@/lib/web3/chain-selector-state";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import { txWriteAvailability } from "@/lib/web3/tx-write-availability";

/** Settlement note is EVM-only this unit — never invent an SVM path. */
const SETTLEMENT_NOTE_SVM_REFUSAL =
  "Payment instructions are not available on this network yet.";

/** Price change is EVM-only this unit (#180). */
const PRICE_CHANGE_SVM_REFUSAL =
  "Changing the asking price is not available on this network yet.";

type ManageSection = "list" | "delist" | "price" | "payment";

function ManageSectionResult({
  section,
  pressedSection,
  error,
  note,
}: {
  section: ManageSection;
  pressedSection: ManageSection | null;
  error: string | null;
  note: { section: ManageSection; role: "status" | "alert"; text: string } | null;
}) {
  if (pressedSection === section && error) {
    return (
      <p className="font-sans text-sm text-status-error" role="alert">
        {error}
      </p>
    );
  }
  if (note?.section === section) {
    return (
      <p
        className={
          note.role === "alert"
            ? "font-sans text-sm text-status-error"
            : "text-sm text-text-secondary"
        }
        role={note.role}
      >
        {note.text}
      </p>
    );
  }
  return null;
}

type Props = {
  tokenId: string;
  chainId: number;
  passportStatus?: PassportStatus;
  /** Entity owner — SVM ownership when live ownerOf is unread. */
  passportOwner?: ProtocolOwner | string;
};

export function ListingEditClient({
  tokenId,
  chainId,
  passportStatus,
  passportOwner,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const writeAvail = txWriteAvailability(account, chainId);
  const address = connectedAddress(account);
  const switchAvail = evmSwitchChainAvailability(account);

  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const eip155 = eip155WhenWagmiOk(wagmi);
  const { writeContractAsync, isPending } = useEvmWriteContract();
  const {
    openFixedPriceConsignment,
    isPending: openPending,
  } = useOpenFixedPriceConsignment();
  const {
    fixedPriceOwnerWithdraw,
    isPending: withdrawPending,
  } = useFixedPriceOwnerWithdraw();
  const { runTx, awaitReceipt, runFlow, busy, error, syncLagged } =
    useTxSync(chainId);
  const { options: openOptions, pending: openOptionsPending } =
    useOpenableTerms(chainId, "fixedPrice");

  const [priceInput, setPriceInput] = useState("");
  const [askingCurrency, setAskingCurrency] = useState("USD");
  const [settlementAsset, setSettlementAsset] = useState<string>(ZERO_ADDRESS);
  const [denominationKind, setDenominationKind] = useState<DenominationKind>(
    DENOMINATION_KIND.Fiat,
  );
  const [settlementNote, setSettlementNote] = useState("");
  const [pressedSection, setPressedSection] = useState<
    "list" | "delist" | "price" | "payment" | null
  >(null);
  const [sectionNote, setSectionNote] = useState<{
    section: "list" | "delist" | "price" | "payment";
    role: "status" | "alert";
    text: string;
  } | null>(null);

  const stack = commercialActive(chainId);
  const passportConfigured = stack?.karPassport != null;
  const modeResolved = resolveCommerceMode("fixedPrice", chainId);
  const modeConfigured = modeResolved.status === "configured";

  const { state: listingState, commerce, paused } = useListingState({
    chainId,
    tokenId,
    ponderListing: null,
  });
  const openAdmission = useCommerceAdmission("fixed_price_open_direct", chainId);
  const delistAdmission = useCommerceAdmission(
    "fixed_price_owner_withdraw",
    chainId,
  );
  const priceAdmission = useCommerceAdmission("fixed_price_set_price", chainId);
  const noteAdmission = useCommerceAdmission(
    "fixed_price_set_settlement_note",
    chainId,
  );
  const packedOpen = commerceAdmissionEvmPacked(openAdmission);
  const delistAvailable = isCommerceAdmissionAvailable(delistAdmission);
  const packedPrice = commerceAdmissionEvmPacked(priceAdmission);
  const packedNote = commerceAdmissionEvmPacked(noteAdmission);
  const evmListingPath = commerce.evmReadsPlanned;

  const tid = BigInt(tokenId);
  const wrongChain =
    writeAvail.available &&
    "walletChainId" in writeAvail &&
    evmListingPath &&
    writeAvail.walletChainId !== chainId;

  useEffect(() => {
    if (!openOptions.available || openOptions.assets.length === 0) return;
    const stillValid = openOptions.assets.some(
      (a) => a.token.toLowerCase() === settlementAsset.toLowerCase(),
    );
    if (!stillValid) {
      setSettlementAsset(openOptions.assets[0]!.token);
    }
  }, [openOptions, settlementAsset]);

  useEffect(() => {
    if (openOptions.fiatCurrencyCodes.length === 0) return;
    if (!openOptions.fiatCurrencyCodes.includes(askingCurrency)) {
      setAskingCurrency(openOptions.fiatCurrencyCodes[0]!);
    }
  }, [openOptions.fiatCurrencyCodes, askingCurrency]);

  useEffect(() => {
    const asset = openOptions.assets.find(
      (a) => a.token.toLowerCase() === settlementAsset.toLowerCase(),
    );
    if (
      asset &&
      denominationKind === DENOMINATION_KIND.Fiat &&
      !asset.fiatDenomination
    ) {
      setDenominationKind(DENOMINATION_KIND.Asset);
    }
  }, [openOptions.assets, settlementAsset, denominationKind]);

  const { holder: passportHolder, refetch: refetchHolder } = usePassportHolder({
    namespace: chainId,
    tokenId,
    projectionOwner: passportOwner,
  });
  const effectiveOwner = passportHolderOwnerAddress(passportHolder);

  const {
    isApproved,
    approveToken,
    approvalBusy,
    refetch: refetchApproval,
  } = useCommerceModeApproval({
    mode: "fixedPrice",
    chainId,
    tokenId,
    enabled: Boolean(packedOpen && address),
  });

  const refetchListing = useCallback(async () => {
    await Promise.all([
      Promise.resolve(refetchHolder()),
      commerce.refetch(),
      refetchApproval(),
    ]);
  }, [refetchHolder, commerce, refetchApproval]);

  const listedDetails = listingStateListedDetails(listingState);
  const active = listedDetails != null;
  const seller = listedDetails?.seller ?? commerce.listing?.seller;
  const notListed = listingStateIsNotListed(listingState);

  const onChainNote = commerce.settlementNote;

  useEffect(() => {
    if (onChainNote) setSettlementNote(onChainNote);
  }, [onChainNote]);

  const isSeller = isOnChainNftOwner(address, seller as string | undefined, chainId);
  const isOwner = isOnChainNftOwner(address, effectiveOwner, chainId);

  const canDelist = Boolean(active && isSeller && delistAvailable);
  const approvalReady = packedOpen == null || isApproved === true;
  const canList = Boolean(notListed && isOwner && address && approvalReady);

  const actionsPending =
    isPending || openPending || withdrawPending || busy || approvalBusy;
  const auctionHint =
    passportStatus !== undefined && passportStatus !== "VERIFIED"
      ? AUCTION_REQUIRES_VERIFICATION_HINT
      : DELIST_BEFORE_AUCTION_HINT;

  const selectedAsset = openOptions.assets.find(
    (a) => a.token.toLowerCase() === settlementAsset.toLowerCase(),
  );
  const priceDecimals =
    denominationKind === DENOMINATION_KIND.Asset
      ? (selectedAsset?.decimals ?? null)
      : 8;

  const saveSettlementNote = useCallback(
    async (note: string): Promise<boolean> => {
      if (!packedNote || !note.trim()) return false;
      const result = await runTx(() =>
        writeContractAsync({
          address: packedNote.modeAddress,
          abi: FixedPriceConsignmentAbi,
          functionName: "setSettlementNote",
          args: [tid, stringToHex(note.trim())],
          chainId: wc ?? undefined,
        }),
      );
      return result.ok;
    },
    [packedNote, runTx, tid, wc, writeContractAsync],
  );

  const runDelist = useCallback(async () => {
    if (!canDelist || seller == null) return;
    setPressedSection("delist");
    setSectionNote({ section: "delist", role: "status", text: "Delisting…" });
    const result = await runTx(() =>
      fixedPriceOwnerWithdraw({
        chainId,
        tokenId,
        shownSeller: seller,
      }),
    );
    if (result.ok) {
      await refetchListing();
      setSectionNote({ section: "delist", role: "status", text: "Delisted." });
    } else {
      setSectionNote(null);
    }
  }, [
    canDelist,
    seller,
    runTx,
    fixedPriceOwnerWithdraw,
    chainId,
    tokenId,
    refetchListing,
  ]);

  const runApprove = useCallback(async () => {
    if (!address || !packedOpen) return;
    if (wrongChain) {
      if (!switchAvail.available) {
        throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
      }
      if (eip155 == null) return;
        await switchChain(eip155);
    }
    setPressedSection("list");
    setSectionNote({
      section: "list",
      role: "status",
      text: "Approving marketplace…",
    });
    try {
      await approveToken(awaitReceipt);
      setSectionNote({
        section: "list",
        role: "status",
        text: "Marketplace approved.",
      });
    } catch (err) {
      setSectionNote({
        section: "list",
        role: "alert",
        text: txErrorMessage(err),
      });
    }
  }, [
    address,
    wrongChain,
    packedOpen,
    eip155,
    switchChain,
    approveToken,
    awaitReceipt,
    switchAvail,
  ]);

  const runList = useCallback(async () => {
    await runFlow(async () => {
      setPressedSection("list");
      if (!canList) return;
      if (!openOptions.available) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: openOptions.unavailableReason ?? "Cannot list on this chain.",
        });
        return;
      }
      const asset = openOptions.assets.find(
        (a) => a.token.toLowerCase() === settlementAsset.toLowerCase(),
      );
      if (!asset) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: "Select a settlement asset.",
        });
        return;
      }
      if (
        denominationKind === DENOMINATION_KIND.Fiat &&
        !asset.fiatDenomination
      ) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: asset.fiatUnavailableReason ?? FIAT_TOKEN_FEED_REQUIRED_REASON,
        });
        return;
      }
      if (wrongChain) {
        if (!switchAvail.available) {
          throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        }
        if (eip155 == null) return;
        await switchChain(eip155);
      }
      const decimals =
        denominationKind === DENOMINATION_KIND.Asset ? asset.decimals : 8;
      const amount = parseUnits(priceInput || "0", decimals);
      if (amount <= 0n) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: "Enter a valid asking price.",
        });
        return;
      }
      const currencyCode =
        denominationKind === DENOMINATION_KIND.Fiat
          ? encodeCurrencyCode(askingCurrency)
          : ZERO_CURRENCY_CODE;
      const settlement = settlementAsset as `0x${string}`;

      if (!evmListingPath && settlementNote.trim()) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: SETTLEMENT_NOTE_SVM_REFUSAL,
        });
        return;
      }

      setSectionNote({ section: "list", role: "status", text: "Listing…" });
      try {
        if (evmListingPath && settlementNote.trim() && packedOpen) {
          const hash = await openFixedPriceConsignment({
            chainId,
            tokenId,
            denominationKind,
            currencyCode,
            settlementAsset: settlement,
            price: amount,
          });
          await awaitReceipt(hash as `0x${string}`);
          setSectionNote({
            section: "list",
            role: "status",
            text: "Saving payment instructions…",
          });
          if (!(await saveSettlementNote(settlementNote))) {
            setSectionNote(null);
            return;
          }
        } else {
          const result = await runTx(() =>
            openFixedPriceConsignment({
              chainId,
              tokenId,
              denominationKind,
              currencyCode,
              settlementAsset: settlement,
              price: amount,
            }),
          );
          if (!result.ok) {
            setSectionNote(null);
            return;
          }
        }
        await refetchListing();
        setSectionNote({ section: "list", role: "status", text: "Listed." });
      } catch (err) {
        setSectionNote({
          section: "list",
          role: "alert",
          text: txErrorMessage(err),
        });
      }
    });
  }, [
    canList,
    wrongChain,
    openOptions,
    settlementAsset,
    denominationKind,
    priceInput,
    askingCurrency,
    settlementNote,
    evmListingPath,
    packedOpen,
    chainId,
    tokenId,
    refetchListing,
    saveSettlementNote,
    switchChain,
    openFixedPriceConsignment,
    awaitReceipt,
    runTx,
    runFlow,
    switchAvail,
    eip155,
  ]);

  const runUpdatePrice = useCallback(async () => {
    await runFlow(async () => {
      setPressedSection("price");
      if (!canDelist || !packedPrice) return;
      if (priceDecimals == null) return;
      if (wrongChain) {
        if (!switchAvail.available) {
          throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        }
        if (eip155 == null) return;
        await switchChain(eip155);
      }
      const amount = parseUnits(priceInput || "0", priceDecimals);
      if (amount <= 0n) {
        setSectionNote({
          section: "price",
          role: "alert",
          text: "Enter a valid asking price.",
        });
        return;
      }
      setSectionNote({
        section: "price",
        role: "status",
        text: "Updating price…",
      });
      try {
        const result = await runTx(() =>
          writeContractAsync({
            address: packedPrice.modeAddress,
            abi: FixedPriceConsignmentAbi,
            functionName: "setPrice",
            args: [tid, amount],
          }),
        );
        if (!result.ok) {
          setSectionNote(null);
          return;
        }
        if (settlementNote.trim()) {
          setSectionNote({
            section: "price",
            role: "status",
            text: "Saving payment instructions…",
          });
          if (!(await saveSettlementNote(settlementNote))) {
            setSectionNote(null);
            return;
          }
        }
        await refetchListing();
        setSectionNote({
          section: "price",
          role: "status",
          text: "Price updated.",
        });
      } catch (err) {
        setSectionNote({
          section: "price",
          role: "alert",
          text: txErrorMessage(err),
        });
      }
    });
  }, [
    canDelist,
    wrongChain,
    packedPrice,
    priceInput,
    priceDecimals,
    settlementNote,
    tid,
    refetchListing,
    saveSettlementNote,
    switchChain,
    writeContractAsync,
    runTx,
    runFlow,
    switchAvail,
    eip155,
  ]);

  const runSaveSettlementNote = useCallback(async () => {
    if (!active || !isSeller || !packedNote) return;
    setPressedSection("payment");
    if (!settlementNote.trim()) {
      setSectionNote({
        section: "payment",
        role: "alert",
        text: "Enter direct payment instructions.",
      });
      return;
    }
    setSectionNote({
      section: "payment",
      role: "status",
      text: "Saving payment instructions…",
    });
    if (await saveSettlementNote(settlementNote)) {
      setSectionNote({
        section: "payment",
        role: "status",
        text: "Payment instructions saved.",
      });
    } else {
      setSectionNote(null);
    }
  }, [active, isSeller, packedNote, settlementNote, saveSettlementNote]);

  if (!writeAvail.available) {
    return (
      <TxWriteRefusal
        refusal={writeAvail}
        disconnectedTitle="Connect wallet to manage this listing."
        className="space-y-4 rounded-md border border-border-default bg-bg-surface p-6"
      />
    );
  }

  if (wrongChain) {
    const named = commercialNetworkLabel(chainId);
    const switchCopy = named.ok
      ? `Switch to ${named.label}`
      : "Switch to a configured Kargain network.";
    return (
      <div className="space-y-4">
        <p className="text-sm text-text-secondary">
          {switchCopy}
        </p>
        <Button
          type="button"
          onClick={() => {
            if (!switchAvail.available) return;
            if (eip155 != null) void switchChain(eip155);
          }}
        >
          {switchCopy}
        </Button>
      </div>
    );
  }

  if (!passportConfigured || !modeConfigured) {
    return (
      <p className="text-sm text-text-secondary">
        Contracts not configured for this chain.
      </p>
    );
  }

  if (!isSeller && !isOwner) {
    return (
      <p className="text-sm text-text-secondary">
        Only the seller (while listed) or the NFT owner (when not listed) can manage this listing.
      </p>
    );
  }

  const manageBlocks = listingManageBlocks({
    chainId,
    account,
    listingActive: active,
    notListed,
    isSeller,
    isOwner,
    canDelist,
    delistAdmissionRefusal: isCommerceAdmissionRefusal(delistAdmission),
    packedPrice: packedPrice != null,
    packedNote: packedNote != null,
    ascendingConfigured:
      resolveCommerceMode("ascending", chainId).status === "configured",
  });

  const panelShared = {
    openOptions,
    openOptionsPending,
    settlementAsset,
    onSettlementAssetChange: setSettlementAsset,
    denominationKind,
    onDenominationKindChange: setDenominationKind,
    chainId,
    askingCurrency,
    onAskingCurrencyChange: setAskingCurrency,
  } as const;

  return (
    <div className="mx-auto max-w-lg space-y-8 px-4 py-10">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-medium text-text-primary">Manage listing</h1>
        <Button variant="ghost" size="sm" asChild>
          <Link href={`/marketplace/${tokenId}?chain=${chainId}`}>← Back to passport</Link>
        </Button>
      </div>

      <section className="space-y-2 rounded-md border border-border-default bg-bg-primary/80 p-4">
        <p className="text-xs text-text-secondary">Token</p>
        <PassportIdLabel
          tokenId={tokenId}
          chainId={chainId}
          prefix="none"
          variant="mono"
          className="text-sm text-text-primary"
        />
        {active && listedDetails ? (
          <>
            <p className="text-xs text-text-secondary pt-2">Asking price</p>
            <ListingDisplayPrice
              facts={{
                chainId,
                price: listedDetails.price,
                denominationKind: listedDetails.denominationKind,
                asset: listedDetails.asset,
                currencyCode: listedDetails.currencyCode,
                fiatCurrency: listedDetails.fiatCurrency,
              }}
              className="font-mono text-lg font-medium tabular-nums text-text-primary"
            />
          </>
        ) : (
          <p className="text-sm text-text-secondary">
            {listingStateCopy(listingState)}
          </p>
        )}
      </section>

      {manageBlocks.sellerMessaging === "present" ? <SellerMessagingBanner /> : null}
      {manageBlocks.sellerMessaging === "reason" ? (
        <SellerMessagingBanner unavailableCopy={SVM_MESSAGING_UNAVAILABLE} />
      ) : null}

      {manageBlocks.delist === "present" && (
        <section className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">Delist</h2>
          {manageBlocks.auctionHint === "present" ? (
            <p className="font-sans text-sm text-text-secondary" role="status">
              {auctionHint}
            </p>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="border-status-error text-status-error hover:bg-bg-surface"
            disabled={actionsPending}
            onClick={() => void runDelist()}
          >
            {actionsPending ? "Confirming…" : "Delist"}
          </Button>
          <ManageSectionResult
            section="delist"
            pressedSection={pressedSection}
            error={error}
            note={sectionNote}
          />
        </section>
      )}

      {manageBlocks.delistRefusal === "present" ? (
        <CommerceWriteRefusal
          admission={delistAdmission}
          disconnectedTitle="Connect wallet to manage this listing."
          actionLabel="Delist"
          className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4"
        />
      ) : null}

      {manageBlocks.priceChange === "present" && packedPrice != null && (
        <section className="space-y-4 rounded-md border border-accent-warm/40 bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">Update asking price</h2>
          <p className="text-xs text-text-secondary">
            The contract delists and relists in one action (two on-chain steps).
          </p>
          <ListingSellerSettlementPanel
            {...panelShared}
            priceInput={priceInput}
            onPriceInputChange={setPriceInput}
            settlementNote={settlementNote}
            onSettlementNoteChange={setSettlementNote}
            priceInputId="asking-price-update"
            showSettlementFields={false}
            showOpenPairingFields={false}
            disabled={actionsPending}
          />
          <Button
            type="button"
            disabled={actionsPending || priceDecimals == null}
            onClick={() => void runUpdatePrice()}
          >
            {actionsPending ? "Confirming…" : "Update asking price"}
          </Button>
          <ManageSectionResult
            section="price"
            pressedSection={pressedSection}
            error={error}
            note={sectionNote}
          />
        </section>
      )}

      {manageBlocks.priceChange === "reason" && (
        <section className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">Update asking price</h2>
          <p className="font-sans text-xs text-text-secondary" role="status">
            {PRICE_CHANGE_SVM_REFUSAL}
          </p>
        </section>
      )}

      {manageBlocks.paymentNote === "present" && packedNote != null && (
        <section className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">Direct payment instructions</h2>
          <p className="text-xs text-text-secondary">
            Shown to buyers who want to pay you outside Kargain checkout.
          </p>
          <ListingSellerSettlementPanel
            {...panelShared}
            priceInput=""
            onPriceInputChange={() => {}}
            settlementNote={settlementNote}
            onSettlementNoteChange={setSettlementNote}
            priceInputId="settlement-only"
            showAskingFields={false}
            showOpenPairingFields={false}
            disabled={actionsPending}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={actionsPending}
            onClick={() => void runSaveSettlementNote()}
          >
            {actionsPending ? "Confirming…" : "Save payment instructions"}
          </Button>
          <ManageSectionResult
            section="payment"
            pressedSection={pressedSection}
            error={error}
            note={sectionNote}
          />
        </section>
      )}

      {manageBlocks.paymentNote === "reason" && (
        <section className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">Direct payment instructions</h2>
          <p className="font-sans text-xs text-text-secondary" role="status">
            {SETTLEMENT_NOTE_SVM_REFUSAL}
          </p>
        </section>
      )}

      {manageBlocks.listForSale === "present" && (
        <section className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
          <h2 className="text-sm font-medium text-text-primary">List for sale</h2>
          {paused === true ? (
            <CommercePausedNotice mode="fixedPrice" chainId={chainId} />
          ) : null}
          {packedOpen != null && isApproved !== true && (
            <Button
              type="button"
              variant="outline"
              disabled={actionsPending || paused === true}
              onClick={() => void runApprove()}
            >
              {actionsPending ? "Confirming…" : "Approve fixed-price mode"}
            </Button>
          )}
          {packedOpen != null && isApproved === true && (
            <p className="text-xs text-text-secondary">Fixed-price mode approved.</p>
          )}
          <p className="font-sans text-xs text-text-secondary">
            On an on-chain buy, payment splits immediately between you, any
            agent, and the platform — there is no protection window. Undeliverable
            payouts appear under Claims for withdrawClaim.
          </p>
          <ListingSellerSettlementPanel
            {...panelShared}
            priceInput={priceInput}
            onPriceInputChange={setPriceInput}
            settlementNote={settlementNote}
            onSettlementNoteChange={setSettlementNote}
            priceInputId="asking-price-new"
            showSettlementFields={evmListingPath}
            disabled={actionsPending || paused === true}
          />
          {!evmListingPath && settlementNote.trim() ? (
            <p className="font-sans text-xs text-text-secondary" role="status">
              {SETTLEMENT_NOTE_SVM_REFUSAL}
            </p>
          ) : null}
          <Button
            type="button"
            disabled={
              actionsPending ||
              !approvalReady ||
              paused === true ||
              !openOptions.available ||
              (!evmListingPath && Boolean(settlementNote.trim()))
            }
            onClick={() => void runList()}
          >
            {actionsPending ? "Confirming…" : "List for sale"}
          </Button>
          <ManageSectionResult
            section="list"
            pressedSection={pressedSection}
            error={error}
            note={sectionNote}
          />
        </section>
      )}

      {syncLagged && (
        <p role="status" className="font-sans text-xs text-text-tertiary">
          {TX_SYNC_LAG_ADVISORY}
        </p>
      )}
    </div>
  );
}
