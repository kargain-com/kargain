"use client";

import { useActiveAccount, evmSwitchChainAvailability } from "@/hooks/use-active-account";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import { useListingSaleQuote } from "@/hooks/use-listing-sale-quote";
import { useListingBuyFunds } from "@/hooks/use-listing-buy-funds";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { erc20Abi, isAddressEqual, zeroAddress } from "viem";
import { useSimulateContract } from "wagmi";

import { BuyRiskModal } from "@/components/marketplace/buy-risk-modal";
import { CommercePausedNotice } from "@/components/commerce/commerce-paused-notice";
import { DirectPaymentNote } from "@/components/marketplace/direct-payment-note";
import { ListingDisplayPrice } from "@/components/marketplace/listing-display-price";
import { Button } from "@/components/ui/button";
import { CommerceWriteRefusal } from "@/components/shell/commerce-write-refusal";
import { useClaimAssetMeta } from "@/hooks/use-claim-asset-meta";
import { useCommerceModePaused } from "@/hooks/use-commerce-mode-paused";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import {
  deriveListingAskingPrice,
  formatListingAssetAsking,
  toAskingDisplaySource,
} from "@/lib/commerce/listing-price-display";
import {
  commerceAdmissionEvmPacked,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";

import type { ActiveEffectiveListing } from "@/lib/marketplace/effective-listing";
import { useDisplayCurrency } from "@/lib/marketplace/display-currency-context";
import { FIXED_PRICE_R1_DISCLOSURE } from "@/lib/marketplace/fixed-price-r1-disclosure";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import { needsBuyRiskAck } from "@/lib/passport/trust-signals";
import type { PassportStatus } from "@/lib/types/ponder";
import { commercialNetworkLabel } from "@/lib/web3/chain-selector-state";
import { cn } from "@/lib/utils";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import type { VinCheck } from "@/lib/passport/vin-check";

type Props = {
  chainId: number;
  tokenId: string;
  listing: ActiveEffectiveListing;
  passportStatus: PassportStatus;
  vinCheck: VinCheck;
  hadDispute: boolean;
  directPaymentNote: string;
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
 * when the sale opens: native when the asset is the zero address, otherwise an
 * approved ERC-20.
 */
export function ListingBuyPanel({
  chainId,
  tokenId,
  listing,
  passportStatus,
  vinCheck,
  hadDispute,
  directPaymentNote: directPaymentNoteProp,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const buyAdmission = useCommerceAdmission("fixed_price_buy", chainId);
  const packed = commerceAdmissionEvmPacked(buyAdmission);
  const address = packed?.sessionAddress;
  const walletChain = packed?.chainId;
  const switchAvail = evmSwitchChainAvailability(account);

  const router = useRouter();
  const { writeContractAsync, isPending } = useEvmWriteContract();
  const [riskOpen, setRiskOpen] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const { runTx, awaitReceipt, phase, error, syncLagged } = useTxSync(chainId);

  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const eip155 = eip155WhenWagmiOk(wagmi);
  const wrongChain = packed != null && walletChain !== chainId;
  const tid = BigInt(tokenId);
  const requiresRiskAck = needsBuyRiskAck({ passportStatus, vinCheck });
  const { paused: modePaused } = useCommerceModePaused({
    mode: "fixedPrice",
    chainId,
  });

  const directPaymentNote = directPaymentNoteProp;

  const {
    quote,
    asset,
    isLoading: isQuoteLoading,
    quoteUnavailable,
  } = useListingSaleQuote({ chainId, tokenId });
  const isNative = asset != null && isAddressEqual(asset, zeroAddress);
  const assetMeta = useClaimAssetMeta({
    chainId,
    asset: asset ?? zeroAddress,
    isNative: asset == null || isNative,
  });
  const {
    allowance,
    isAllowanceLoading,
    refetchAllowance,
    erc20Balance,
    nativeBalance,
  } = useListingBuyFunds({ chainId, asset, isNative });

  const { convertPrice, ethUsd } = useDisplayCurrency();
  const asking = deriveListingAskingPrice({
    denominationKind: listing.denominationKind,
    price: listing.price,
    currencyCode: listing.currencyCode,
    asset: listing.asset,
    chainId,
    erc20Decimals: assetMeta.decimals,
  });
  const askingDisplay = toAskingDisplaySource(asking, {
    ethUsd1e8: ethUsd ?? null,
  });
  // Asset: settlement units (payout truth). Fiat: nav display currency.
  const sellerReceives =
    asking.status === "asset"
      ? formatListingAssetAsking(
          asking.amount,
          asking.decimals,
          asking.unitLabel,
        )
      : askingDisplay != null
        ? convertPrice(askingDisplay.amount1e8, askingDisplay.listingCurrency)
        : "—";
  const isSeller = Boolean(
    address &&
      listing.seller &&
      address.toLowerCase() === listing.seller.toLowerCase(),
  );

  const needsApproval = useMemo(() => {
    if (isNative || allowance == null || quote == null) return false;
    return allowance < quote;
  }, [isNative, allowance, quote]);

  const insufficientBalance = useMemo(() => {
    if (quote == null) return false;
    if (isNative) {
      return nativeBalance != null && nativeBalance.value < quote;
    }
    return erc20Balance != null && erc20Balance < quote;
  }, [quote, isNative, nativeBalance, erc20Balance]);

  const canSimulate = Boolean(
    packed &&
      quote != null &&
      !quoteUnavailable &&
      !needsApproval &&
      !insufficientBalance,
  );

  const { error: simulateError } = useSimulateContract({
    address: packed?.modeAddress,
    abi: FixedPriceConsignmentAbi,
    functionName: "buy",
    args: [tid],
    value: isNative ? quote : 0n,
    chainId: wc,
    query: { enabled: canSimulate && wc != null },
  });

  const executeBuy = useCallback(async () => {
    setTxError(null);
    if (!packed || quote == null) return;
    try {
      if (wrongChain) {
        if (!switchAvail.available) throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        if (wc == null) throw new Error('switchChain unavailable: unresolved_namespace');
        if (eip155 == null) return;
        await switchChain(eip155);
      }

      if (!isNative && asset && (allowance ?? 0n) < quote) {
        const hash = await writeContractAsync({
          address: asset,
          abi: erc20Abi,
          functionName: "approve",
          args: [packed.modeAddress, quote],
        });
        await awaitReceipt(hash);
        await refetchAllowance();
        return;
      }

      if (simulateError) {
        setTxError(txErrorMessage(simulateError));
        return;
      }

      const result = await runTx(() =>
        writeContractAsync({
          address: packed.modeAddress,
          abi: FixedPriceConsignmentAbi,
          functionName: "buy",
          args: [tid],
          value: isNative ? quote : 0n,
        }),
      );
      if (result.ok) {
        router.push(`/marketplace/${tokenId}/purchased?chain=${chainId}`);
      }
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }, [
    packed,
    quote,
    wrongChain,
    switchChain,
    wc,
    isNative,
    asset,
    allowance,
    writeContractAsync,
    awaitReceipt,
    refetchAllowance,
    simulateError,
    runTx,
    tid,
    router,
    tokenId,
    chainId, switchAvail, eip155]);

  const handleBuyClick = () => {
    if (requiresRiskAck) {
      setTxError(null);
      setRiskOpen(true);
      return;
    }
    void executeBuy();
  };

  const youPay = (() => {
    if (isQuoteLoading) return "—";
    if (quoteUnavailable || quote == null) return "Unavailable";
    if (assetMeta.decimals == null) return "Unavailable";
    const decimals = assetMeta.decimals;
    const symbol = assetMeta.symbol ?? assetMeta.nativeSymbol;
    return formatListingAssetAsking(quote, decimals, symbol);
  })();

  const buyDisabled =
    modePaused === true ||
    isPending ||
    phase !== "idle" ||
    quote == null ||
    quoteUnavailable ||
    insufficientBalance ||
    (!isNative && isAllowanceLoading);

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

  const directPaymentBlock =
    directPaymentNote.length > 0 ? (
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

        {modePaused === true ? (
          <CommercePausedNotice mode="fixedPrice" />
        ) : null}

        <div className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4">
          <DisclosureRow label="Seller receives" value={sellerReceives} />
          <DisclosureRow
            label="You pay"
            value={youPay}
            valueClassName="text-xs text-text-secondary"
          />
          <DisclosureRow
            label="Rate at settlement"
            value={
              isQuoteLoading
                ? "—"
                : quoteUnavailable
                  ? "Unavailable"
                  : "Locked at transaction time"
            }
            valueClassName="text-xs text-text-secondary"
          />
          <p className="font-sans text-xs text-text-tertiary">
            Seller receives is after the platform fee (and any agent share)
            snapshotted when the sale opened.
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
        {(txError ?? error) && (
          <p className="text-sm text-status-error" role="alert">
            {txError ?? error}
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
        onConfirm={() => {
          setRiskOpen(false);
          void executeBuy();
        }}
        isPending={isPending || phase !== "idle"}
      />
    </>
  );
}
