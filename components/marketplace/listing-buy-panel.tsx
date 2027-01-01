"use client";

import { useActiveAccount, connectedAddress, evmSwitchChainAvailability } from "@/hooks/use-active-account";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import { useListingSaleQuote } from "@/hooks/use-listing-sale-quote";
import { useListingBuyFunds } from "@/hooks/use-listing-buy-funds";
import { useFixedPriceBuy } from "@/hooks/use-fixed-price-buy";
import { useFixedPriceBuyPlan } from "@/hooks/use-fixed-price-buy-plan";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { erc20Abi } from "viem";
import { useSimulateContract } from "wagmi";

import { BuyRiskModal } from "@/components/marketplace/buy-risk-modal";
import { CommercePausedNotice } from "@/components/commerce/commerce-paused-notice";
import { DirectPaymentNote } from "@/components/marketplace/direct-payment-note";
import { ListingDisplayPrice } from "@/components/marketplace/listing-display-price";
import { Button } from "@/components/ui/button";
import { CommerceWriteRefusal } from "@/components/shell/commerce-write-refusal";
import { useClaimAssetMeta } from "@/hooks/use-claim-asset-meta";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import {
  deriveListingAskingPriceForDisplay,
  formatListingSettlementAmount,
  isNativeSettlementAsset,
  toListingAskingDisplaySource,
} from "@/lib/commerce/listing-settlement-display";
import {
  SELLER_RECEIVES_AFTER_FEES,
  SELLER_RECEIVES_BEFORE_FEES,
  SELLER_RECEIVES_UNKNOWN,
  listingSellerShare,
} from "@/lib/commerce/listing-seller-share";
import { listingCheckoutAmount } from "@/lib/commerce/listing-sale-quote";
import { fixedPriceBuyStopNamesLotCause } from "@/lib/commerce/fixed-price-buy";
import type { ListingBlockState } from "@/lib/marketplace/listing-page-blocks";
import { writeConfirmStatusUnknownCopy } from "@/lib/web3/write-confirm-copy";
import {
  commerceAdmissionEvmPacked,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";

import type { ActiveEffectiveListing } from "@/lib/marketplace/effective-listing";
import { useDisplayCurrency } from "@/lib/marketplace/display-currency-context";
import { FIXED_PRICE_R1_DISCLOSURE } from "@/lib/marketplace/fixed-price-r1-disclosure";
import { txErrorMessage, txRefusalCopy } from "@/lib/marketplace/tx-error-message";
import { isOnChainNftOwner } from "@/lib/passport/passport-holder";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { needsBuyRiskAck } from "@/lib/passport/trust-signals";
import type { PassportStatus } from "@/lib/types/ponder";
import { commercialNetworkLabel } from "@/lib/web3/chain-selector-state";
import { cn } from "@/lib/utils";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import {
  SvmWriteOwnerRefusal,
  svmWriteOwnerRefusalCopy,
} from "@/lib/web3/svm-write-owner-refusal";
import type { VinCheck } from "@/lib/passport/vin-check";

type Props = {
  chainId: number;
  tokenId: string;
  listing: ActiveEffectiveListing;
  passportStatus: PassportStatus;
  vinCheck: VinCheck;
  hadDispute: boolean;
  directPaymentNote: string;
  pause: ListingBlockState;
  directPayment: ListingBlockState;
  onPurchaseOutcome?: (outcome: {
    sentence: string;
    unknown: boolean;
  } | null) => void;
};

function DisclosureRow({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="font-sans text-xs text-text-tertiary">{label}</span>
      <span
        className={cn(
          "font-mono text-sm text-text-primary text-right",
          valueClassName,
        )}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * Buyer checkout for a fixed-price consignment. The settlement asset is fixed
 * when the sale opens: native when the asset is the zero address or the
 * all-zero Solana key, otherwise an approved ERC-20.
 */
export function ListingBuyPanel({
  chainId,
  tokenId,
  listing,
  passportStatus,
  vinCheck,
  hadDispute,
  directPaymentNote,
  pause,
  directPayment,
  onPurchaseOutcome,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const buyAdmission = useCommerceAdmission("fixed_price_buy", chainId);
  const packed = commerceAdmissionEvmPacked(buyAdmission);
  const address = connectedAddress(account);
  const walletChain = packed?.chainId;
  const switchAvail = evmSwitchChainAvailability(account);

  const router = useRouter();
  const { writeContractAsync, isPending: approvePending } = useEvmWriteContract();
  const { fixedPriceBuy, nameBuyStop, isPending: buyPending } = useFixedPriceBuy();
  const isPending = approvePending || buyPending;
  const [riskOpen, setRiskOpen] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [pressedAmount, setPressedAmount] = useState<bigint | null>(null);
  const { runTx, awaitReceipt, phase, error, syncLagged } = useTxSync(chainId);

  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const eip155 = eip155WhenWagmiOk(wagmi);
  const wrongChain = packed != null && walletChain !== chainId;
  const tid = BigInt(tokenId);
  const requiresRiskAck = needsBuyRiskAck({ passportStatus, vinCheck });
  const {
    quote,
    asset,
    isLoading: isQuoteLoading,
    quoteUnavailable,
  } = useListingSaleQuote({ chainId, tokenId });
  const checkoutAmount = listingCheckoutAmount({
    chainId,
    listingPrice: listing.price,
    evmQuote: quote,
  });
  const checkoutPending = checkoutAmount == null && isQuoteLoading;
  const checkoutUnavailable =
    checkoutAmount == null && !checkoutPending && (quoteUnavailable || listing.price.length === 0);
  const settlementAsset = asset ?? listing.asset;
  const isNative = isNativeSettlementAsset(chainId, settlementAsset);
  const assetMeta = useClaimAssetMeta({
    chainId,
    asset: settlementAsset,
    isNative: asset == null || isNative,
  });
  const {
    allowance,
    isAllowanceLoading,
    refetchAllowance,
    erc20Balance,
    nativeBalance,
  } = useListingBuyFunds({ chainId, asset: settlementAsset, isNative });

  const { convertPrice, ethUsd } = useDisplayCurrency();
  const asking = deriveListingAskingPriceForDisplay({
    denominationKind: listing.denominationKind,
    price: listing.price,
    currencyCode: listing.currencyCode,
    asset: listing.asset,
    chainId,
    erc20Decimals: assetMeta.decimals,
  });
  const askingDisplay = toListingAskingDisplaySource(asking, chainId, {
    ethUsd1e8: ethUsd ?? null,
  });
  let listingPrice: bigint | null = null;
  try {
    listingPrice = BigInt(listing.price);
  } catch {
    listingPrice = null;
  }
  const share =
    listingPrice != null
      ? listingSellerShare({
          price: listingPrice,
          platformFeeBps: listing.platformFeeBps,
          agent: listing.agent,
          floor: listing.floor,
          compensationForm: listing.compensationForm,
          commissionBps: listing.commissionBps,
        })
      : null;
  const sellerReceives = (() => {
    if (share == null) return "—";
    if (share.status === "unknown") return "—";
    if (asking.status === "asset") {
      return formatListingSettlementAmount(
        chainId,
        share.amount,
        asking.decimals,
        asking.unitLabel,
      );
    }
    if (askingDisplay != null) {
      return convertPrice(askingDisplay.amount1e8, askingDisplay.listingCurrency);
    }
    return "—";
  })();
  const sellerReceivesNote =
    share?.status === "known"
      ? SELLER_RECEIVES_AFTER_FEES
      : share?.status === "unknown"
        ? SELLER_RECEIVES_UNKNOWN
        : SELLER_RECEIVES_BEFORE_FEES;
  const isSeller = isOnChainNftOwner(address, listing.seller, chainId);
  const svmCheckout = packed == null && isCommerceAdmissionAvailable(buyAdmission);
  const buyPlan = useFixedPriceBuyPlan({
    enabled: svmCheckout && checkoutAmount != null && address != null && !isSeller,
    account,
    chainId,
    tokenId,
    shownPrice: checkoutAmount ?? null,
    shownSeller: listing.seller,
    shownAsset: listing.asset,
    buyer: address,
  });
  const svmDisclosure =
    buyPlan.planned != null &&
    buyPlan.planned.ok &&
    "disclosure" in buyPlan.planned &&
    checkoutAmount != null &&
    buyPlan.planned.disclosure.price === checkoutAmount
      ? buyPlan.planned.disclosure
      : null;
  const svmPlanError =
    svmCheckout && buyPlan.planned != null && !buyPlan.planned.ok
      ? svmWriteOwnerRefusalCopy(
          new SvmWriteOwnerRefusal({
            owner: "fixedPriceBuy",
            cause: buyPlan.planned.cause,
            price: buyPlan.planned.price,
            namespace: chainId,
          }),
        )
      : null;

  const needsApproval = useMemo(() => {
    if (packed == null || isNative || allowance == null || checkoutAmount == null) {
      return false;
    }
    return allowance < checkoutAmount;
  }, [packed, isNative, allowance, checkoutAmount]);

  const insufficientBalance = useMemo(() => {
    if (checkoutAmount == null) return false;
    if (isNative) {
      const need = svmDisclosure?.total ?? checkoutAmount;
      return nativeBalance != null && nativeBalance.value < need;
    }
    return erc20Balance != null && erc20Balance < checkoutAmount;
  }, [checkoutAmount, isNative, nativeBalance, erc20Balance, svmDisclosure]);

  const canSimulate = Boolean(
    packed &&
      checkoutAmount != null &&
      !checkoutUnavailable &&
      !needsApproval &&
      !insufficientBalance,
  );

  const { error: simulateError } = useSimulateContract({
    address: packed?.modeAddress,
    abi: FixedPriceConsignmentAbi,
    functionName: "buy",
    args: [tid],
    value: isNative ? checkoutAmount : 0n,
    chainId: wc,
    query: { enabled: canSimulate && wc != null },
  });

  const disclosureReady =
    !svmCheckout ||
    (svmDisclosure != null &&
      checkoutAmount != null &&
      svmDisclosure.price === checkoutAmount);

  const executeBuy = useCallback(async (limit: bigint) => {
    setTxError(null);
    if (checkoutAmount == null) return;
    if (checkoutAmount !== limit) {
      setPressedAmount(null);
      setTxError("The asking price changed. Press Buy now again.");
      return;
    }
    try {
      if (wrongChain) {
        if (!switchAvail.available) throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        if (wc == null) throw new Error('switchChain unavailable: unresolved_namespace');
        if (eip155 == null) return;
        await switchChain(eip155);
      }

      if (
        packed != null &&
        !isNative &&
        settlementAsset &&
        isEvmHexAddress(settlementAsset) &&
        (allowance ?? 0n) < limit
      ) {
        const hash = await writeContractAsync({
          address: settlementAsset,
          abi: erc20Abi,
          functionName: "approve",
          args: [packed.modeAddress, limit],
        });
        await awaitReceipt(hash);
        await refetchAllowance();
        return;
      }

      if (packed != null && simulateError) {
        setTxError(txErrorMessage(simulateError));
        return;
      }

      const result = await runTx(() =>
        fixedPriceBuy({
          chainId,
          tokenId,
          shownPrice: limit,
          shownSeller: listing.seller,
          shownAsset: listing.asset,
          evmValue: isNative ? limit : 0n,
        }),
      );
      if (result.ok) {
        onPurchaseOutcome?.(null);
        router.push(`/marketplace/${tokenId}/purchased?chain=${chainId}`);
        return;
      }
      if (result.refusal.kind === "status_unknown") {
        const sentence = writeConfirmStatusUnknownCopy();
        setTxError(sentence);
        onPurchaseOutcome?.({ sentence, unknown: true });
        return;
      }
      let sentence = txRefusalCopy(result.refusal);
      if (fixedPriceBuyStopNamesLotCause(result.refusal.kind)) {
        const named = await nameBuyStop({
          chainId,
          tokenId,
          shownPrice: limit,
          shownSeller: listing.seller,
          shownAsset: listing.asset,
        });
        if (named != null) sentence = svmWriteOwnerRefusalCopy(named);
      }
      setTxError(sentence);
      onPurchaseOutcome?.({ sentence, unknown: false });
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }, [
    packed,
    checkoutAmount,
    wrongChain,
    switchChain,
    wc,
    isNative,
    settlementAsset,
    allowance,
    writeContractAsync,
    awaitReceipt,
    refetchAllowance,
    simulateError,
    runTx,
    fixedPriceBuy,
    nameBuyStop,
    chainId,
    tokenId,
    listing.seller,
    listing.asset,
    router,
    switchAvail,
    eip155,
    onPurchaseOutcome,
  ]);

  const handleBuyClick = () => {
    if (checkoutAmount == null) return;
    setPressedAmount(checkoutAmount);
    if (requiresRiskAck) {
      setTxError(null);
      setRiskOpen(true);
      return;
    }
    void executeBuy(checkoutAmount);
  };

  const youPay = (() => {
    if (checkoutPending) return "—";
    if (checkoutUnavailable || checkoutAmount == null) return "Unavailable";
    if (assetMeta.decimals == null && asking.status !== "asset") return "Unavailable";
    if (asking.status === "asset") {
      return formatListingSettlementAmount(
        chainId,
        checkoutAmount,
        asking.decimals,
        asking.unitLabel,
      );
    }
    const decimals = assetMeta.decimals;
    if (decimals == null) return "Unavailable";
    const symbol = assetMeta.symbol ?? assetMeta.nativeSymbol;
    return formatListingSettlementAmount(chainId, checkoutAmount, decimals, symbol);
  })();

  const buyDisabled =
    pause === "reason" ||
    isPending ||
    phase !== "idle" ||
    checkoutAmount == null ||
    checkoutUnavailable ||
    insufficientBalance ||
    svmPlanError != null ||
    !disclosureReady ||
    (!isNative && packed != null && isAllowanceLoading);

  const buyLabel =
    phase !== "idle"
      ? "Confirming…"
      : needsApproval
        ? `Approve ${assetMeta.symbol ?? "token"}`
        : "Buy now";

  const priceBlock = (
    <div className="rounded-md border border-border-default bg-bg-surface p-4 space-y-2">
      <ListingDisplayPrice
        facts={{
          chainId,
          price: listing.price,
          denominationKind: listing.denominationKind,
          asset: listing.asset,
          currencyCode: listing.currencyCode,
          fiatCurrency: listing.fiatCurrency,
          erc20Decimals: assetMeta.decimals,
        }}
        showLabel
        label="asking"
      />
    </div>
  );

  const pauseBlock =
    pause === "reason" ? (
      <CommercePausedNotice mode="fixedPrice" chainId={chainId} />
    ) : null;

  const directPaymentBlock =
    directPayment === "present" ? (
      <DirectPaymentNote
        note={directPaymentNote}
        chainId={chainId}
        price={listing.price}
        denominationKind={listing.denominationKind}
        asset={listing.asset}
        currencyCode={listing.currencyCode}
        fiatCurrency={listing.fiatCurrency}
        erc20Decimals={assetMeta.decimals}
      />
    ) : null;

  if (!isCommerceAdmissionAvailable(buyAdmission)) {
    return (
      <div className="space-y-3">
        {priceBlock}
        {pauseBlock}
        {directPaymentBlock}
        {isCommerceAdmissionRefusal(buyAdmission) ? (
          <CommerceWriteRefusal
            admission={buyAdmission}
            disconnectedTitle="Connect wallet to buy"
            actionLabel="Buy now"
            className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4"
          />
        ) : null}
      </div>
    );
  }

  if (isSeller) {
    return (
      <div className="space-y-3">
        {priceBlock}
        {pauseBlock}
        <p className="text-sm text-text-secondary">You listed this vehicle.</p>
        {directPaymentBlock ? (
          <>
            <p className="font-sans text-xs text-text-tertiary">
              Buyers see these direct payment instructions.
            </p>
            {directPaymentBlock}
          </>
        ) : null}
      </div>
    );
  }

  if (wrongChain) {
    const named = commercialNetworkLabel(chainId);
    return (
      <div className="space-y-3">
        {priceBlock}
        {pauseBlock}
        <div className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4">
          <p className="text-sm text-text-secondary">
            {named.ok
              ? `Switch to ${named.label}`
              : "Switch to a configured Kargain network."}
          </p>
          <Button
            type="button"
            onClick={() => {
              if (!switchAvail.available) return;
              if (wc == null) return;
              if (eip155 != null) void switchChain(eip155);
            }}
          >
            Switch network
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
        <ListingDisplayPrice
          facts={{
            chainId,
            price: listing.price,
            denominationKind: listing.denominationKind,
            asset: listing.asset,
            currencyCode: listing.currencyCode,
            fiatCurrency: listing.fiatCurrency,
            erc20Decimals: assetMeta.decimals,
          }}
          showLabel
          label="asking"
        />

        {directPaymentBlock}

        {pauseBlock}

        <div className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4">
          <DisclosureRow label="Seller receives" value={sellerReceives} />
          <DisclosureRow
            label="You pay"
            value={youPay}
            valueClassName="text-xs text-text-secondary"
          />
          {svmDisclosure != null ? (
            <>
              <DisclosureRow
                label="Escrow rent"
                value={svmDisclosure.escrowRentLabel}
                valueClassName="text-xs text-text-secondary"
              />
              <DisclosureRow
                label="Network fee"
                value={svmDisclosure.messageFeeLabel}
                valueClassName="text-xs text-text-secondary"
              />
              <DisclosureRow
                label="Total"
                value={svmDisclosure.totalLabel}
                valueClassName="text-xs text-text-secondary"
              />
              <p className="font-sans text-xs text-text-tertiary">
                {svmDisclosure.priorityFeeNote}
              </p>
            </>
          ) : (
            <DisclosureRow
              label="Rate at settlement"
              value={
                isQuoteLoading
                  ? "—"
                  : quoteUnavailable
                    ? "Unavailable"
                    : "The lot price in the settlement asset"
              }
              valueClassName="text-xs text-text-secondary"
            />
          )}
          <p className="font-sans text-xs text-text-tertiary">
            {sellerReceivesNote}
          </p>
        </div>

        <p className="font-sans text-xs text-text-secondary">
          {FIXED_PRICE_R1_DISCLOSURE}
        </p>

        <Button
          type="button"
          className="w-full"
          disabled={buyDisabled}
          onClick={handleBuyClick}
        >
          {buyLabel}
        </Button>
        {insufficientBalance && (
          <p className="text-sm text-text-secondary">
            Insufficient {assetMeta.symbol ?? assetMeta.nativeSymbol} balance.
          </p>
        )}
        {(txError ?? svmPlanError ?? error) && (
          <p className="text-sm text-status-error" role="alert">
            {txError ?? svmPlanError ?? error}
          </p>
        )}
        {syncLagged && (
          <p role="status" className="font-sans text-xs text-text-tertiary">
            {TX_SYNC_LAG_ADVISORY}
          </p>
        )}
      </div>

      <BuyRiskModal
        open={riskOpen}
        onOpenChange={setRiskOpen}
        passportStatus={passportStatus}
        vinCheck={vinCheck}
        hadDispute={hadDispute}
        tokenId={tokenId}
        amountLabel={
          pressedAmount != null && asking.status === "asset"
            ? formatListingSettlementAmount(
                chainId,
                pressedAmount,
                asking.decimals,
                asking.unitLabel,
              )
            : pressedAmount != null && assetMeta.decimals != null
              ? formatListingSettlementAmount(
                  chainId,
                  pressedAmount,
                  assetMeta.decimals,
                  assetMeta.symbol ?? assetMeta.nativeSymbol,
                )
              : undefined
        }
        onConfirm={() => {
          setRiskOpen(false);
          if (pressedAmount == null) return;
          void executeBuy(pressedAmount);
        }}
        isPending={isPending || phase !== "idle"}
      />
    </>
  );
}
