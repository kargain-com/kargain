"use client";

import { useActiveAccount, requireEvmSession, evmSwitchChainAvailability } from "@/hooks/use-active-account";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

import { useCallback, useMemo, useState } from "react";
import { useReadContract } from "wagmi";

import {
  ReturnCooldownDisplay,
  useReturnRemainingSeconds,
} from "@/components/marketplace/return-cooldown-display";
import { Button } from "@/components/ui/button";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { formatWindowDurationLabel } from "@/lib/commerce/format-window-duration";
import { commerceModeAbi } from "@/lib/commerce/mode";
import type { CommerceMode } from "@/lib/commerce/mode";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import { useCommerceModeEvmReadAddress } from "@/hooks/use-commerce-mode-evm-read-address";
import { CommerceWriteRefusal } from "@/components/shell/commerce-write-refusal";
import {
  commerceAdmissionEvmPacked,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";

type Props = {
  mode: CommerceMode;
  chainId: number;
  tokenId: string;
  /** `recallRequestTimestamp(tokenId)`; zero when no recall is pending. */
  recallRequestedAt: bigint;
  /** Recall only applies while an agent holds the live consignment. */
  hasAgent: boolean;
  onChanged?: () => void;
};

function recallIntroCopy(
  mode: CommerceMode,
  cooldownSec: number | null,
): string {
  const label = formatWindowDurationLabel(cooldownSec ?? undefined);
  const after = label
    ? `After ${label} you may force the recall on-chain.`
    : "After the recall cooldown you may force the recall on-chain.";
  if (mode === "fixedPrice") {
    return `Your KarPro can price and sell this vehicle without further approval. If they are unresponsive, request it back. ${after}`;
  }
  return `A recall request does not stop bidding — if a qualifying bid lands first, the sale stands. ${after}`;
}

/**
 * Owner recall on an agented consignment (`Recall.requestRecall` /
 * `forceRecall`). Replaces the escrow return-request flow.
 */
export function OwnerRecallPanel({
  mode,
  chainId,
  tokenId,
  recallRequestedAt,
  hasAgent,
  onChanged,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const evm = requireEvmSession(account);
  const walletChain = evm.ok ? evm.chainId : undefined;
  const switchAvail = evmSwitchChainAvailability(account);

  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const eip155 = eip155WhenWagmiOk(wagmi);
      const { writeContractAsync, isPending } = useEvmWriteContract();
  const { runTx, phase, error, syncLagged } = useTxSync(chainId);
  const [txError, setTxError] = useState<string | null>(null);

  const requestAdmission = useCommerceAdmission(
    mode === "fixedPrice"
      ? "fixed_price_request_recall"
      : "ascending_request_recall",
    chainId,
  );
  const packed = commerceAdmissionEvmPacked(requestAdmission);
  const readAddress = useCommerceModeEvmReadAddress(mode, chainId);
  const market = packed?.modeAddress ?? readAddress;
  const abi = commerceModeAbi(mode);
  const tid = useMemo(() => BigInt(tokenId), [tokenId]);
  const wrongChain = evm.ok && walletChain !== chainId;
  const busy = isPending || phase !== "idle";

  const { data: cooldownRaw } = useReadContract({
    address: market,
    abi,
    functionName: "recallCooldown",
    chainId: wc,
    query: { enabled: Boolean(market), staleTime: 300_000 },
  });
  const cooldownSec =
    typeof cooldownRaw === "bigint"
      ? Number(cooldownRaw)
      : typeof cooldownRaw === "number"
        ? cooldownRaw
        : null;

  const remaining = useReturnRemainingSeconds(recallRequestedAt);
  const cooldownActive = recallRequestedAt > 0n && remaining > 0n;
  const cooldownElapsed = recallRequestedAt > 0n && remaining <= 0n;
  const noRequestYet = recallRequestedAt === 0n;

  const run = useCallback(
    async (functionName: "requestRecall" | "forceRecall") => {
      if (!market) return;
      setTxError(null);
      try {
        if (wrongChain) {
        if (!switchAvail.available) throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        if (wc == null) throw new Error('switchChain unavailable: unresolved_namespace');
        if (eip155 == null) return;
        await switchChain(eip155);
      }
        const result = await runTx(() =>
          writeContractAsync({
            address: market,
            abi,
            functionName,
            args: [tid],
          }),
        );
        if (result.ok) onChanged?.();
      } catch (err) {
        setTxError(txErrorMessage(err));
      }
    },
    [
      market,
      abi,
      wrongChain,
      switchChain,
      wc,
      writeContractAsync,
      tid,
      onChanged,
      runTx, switchAvail, eip155],
  );

  if (!hasAgent) return null;

  if (!isCommerceAdmissionAvailable(requestAdmission)) {
    if (!isCommerceAdmissionRefusal(requestAdmission)) return null;
    return (
      <div className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
        <CommerceWriteRefusal
          admission={requestAdmission}
          disconnectedTitle="Connect your wallet to request this vehicle back."
          actionLabel="Request recall"
        />
      </div>
    );
  }

  return (
    <div className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
      <div>
        <p className="font-sans text-xs font-medium uppercase tracking-[0.12em] text-text-tertiary">
          Recall from agent
        </p>
        <p className="mt-2 text-sm text-text-secondary">
          {recallIntroCopy(mode, cooldownSec)}
        </p>
      </div>

      {noRequestYet && (
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled={busy}
          onClick={() => void run("requestRecall")}
        >
          {busy ? "Confirming…" : "Request recall"}
        </Button>
      )}

      {(cooldownActive || cooldownElapsed) && (
        <>
          <ReturnCooldownDisplay returnRequestedAt={recallRequestedAt} />
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              className="w-full border-status-error text-status-error hover:bg-bg-surface"
              disabled={busy || cooldownActive}
              onClick={() => void run("forceRecall")}
            >
              {busy ? "Confirming…" : "Force recall"}
            </Button>
            {cooldownActive && (
              <p className="text-center text-xs text-text-secondary">
                Available after countdown ends
              </p>
            )}
          </div>
        </>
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
  );
}
