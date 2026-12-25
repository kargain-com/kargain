"use client";

import { useActiveAccount, requireEvmSession, evmSwitchChainAvailability } from "@/hooks/use-active-account";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

import { useCallback, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { lowerCommissionConcessionEffect } from "@/lib/commerce/compensation-form";
import {
  deriveAgentLowerCommissionConcession,
  isConcessionAvailable,
} from "@/lib/commerce/concession-surface";
import type { CompensationForm } from "@/lib/commerce/denomination";
import {
  commerceModeAbi,
  type CommerceMode,
} from "@/lib/commerce/mode";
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
  live: boolean | undefined;
  isConsignmentAgent: boolean | undefined;
  compensationForm: CompensationForm | undefined;
  snapshotCommissionBps: number | undefined;
  onChanged?: () => void;
  /** When true, omit the outer card chrome (embedded in another panel). */
  embedded?: boolean;
};

function parseCommissionBps(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const pct = Number(trimmed);
  if (!Number.isFinite(pct) || pct < 0) return null;
  return Math.round(pct * 100);
}

/**
 * Agent concession: `lowerCommission` on a live Commission-form consignment.
 * Availability from {@link deriveAgentLowerCommissionConcession} — mode-agnostic.
 */
export function AgentLowerCommissionPanel({
  mode,
  chainId,
  tokenId,
  live,
  isConsignmentAgent,
  compensationForm,
  snapshotCommissionBps,
  onChanged,
  embedded = false,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const evm = requireEvmSession(account);
  const walletChain = evm.ok ? evm.chainId : undefined;
  const switchAvail = evmSwitchChainAvailability(account);

  const wagmiChain = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmiChain);
  const eip155 = eip155WhenWagmiOk(wagmiChain);
;
      const { writeContractAsync, isPending } = useEvmWriteContract();
  const { runTx, phase, error, syncLagged } = useTxSync(chainId);
  const busy = isPending || phase !== "idle";

  const admission = useCommerceAdmission(
    mode === "fixedPrice"
      ? "fixed_price_lower_commission"
      : "ascending_lower_commission",
    chainId,
  );
  const packed = commerceAdmissionEvmPacked(admission);
  const readAddress = useCommerceModeEvmReadAddress(mode, chainId);
  const market = packed?.modeAddress ?? readAddress;
  const abi = commerceModeAbi(mode);
  const tid = useMemo(() => BigInt(tokenId), [tokenId]);
  const wrongChain = evm.ok && walletChain !== chainId;

  const gate = deriveAgentLowerCommissionConcession({
    live,
    isConsignmentAgent,
    compensationForm,
    snapshotCommissionBps,
  });

  const [input, setInput] = useState("");
  const [txError, setTxError] = useState<string | null>(null);

  const nextBps = useMemo(() => parseCommissionBps(input), [input]);
  const currentBps = snapshotCommissionBps ?? 0;
  const canSubmit =
    nextBps != null && nextBps < currentBps && nextBps >= 0;
  const invalid = input.trim().length > 0 && !canSubmit;

  const runLower = useCallback(async () => {
    if (!market || !canSubmit || nextBps == null) return;
    if (wrongChain) {
        if (!switchAvail.available) throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
        if (eip155 == null) return;
        await switchChain(eip155);
      }
    setTxError(null);
    try {
      const result = await runTx(() =>
        writeContractAsync({
          address: market,
          abi,
          functionName: "lowerCommission",
          args: [tid, nextBps],
        }),
      );
      if (!result.ok) return;
      setInput("");
      onChanged?.();
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }, [
    market,
    canSubmit,
    nextBps,
    wrongChain,
    switchChain,
    writeContractAsync,
    abi,
    tid,
    onChanged,
    runTx, switchAvail, eip155]);

  if (!isConcessionAvailable(gate)) return null;

  if (!isCommerceAdmissionAvailable(admission)) {
    if (!isCommerceAdmissionRefusal(admission)) return null;
    const refusal = (
      <CommerceWriteRefusal
        admission={admission}
        disconnectedTitle="Connect your wallet to lower commission."
        actionLabel="Lower commission"
      />
    );
    if (embedded) return <div className="space-y-3">{refusal}</div>;
    return (
      <div className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4">
        {refusal}
      </div>
    );
  }

  const effect = lowerCommissionConcessionEffect();
  const currentPct = (currentBps / 100).toFixed(2);

  const body = (
    <>
      <div className="space-y-1">
        {!embedded && (
          <p className="font-sans text-xs font-medium uppercase tracking-[0.12em] text-text-tertiary">
            Commission
          </p>
        )}
        <p className="font-mono text-sm tabular-nums text-text-primary">
          {currentPct}%
        </p>
        <p className="font-sans text-sm text-text-secondary">{effect}</p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`lower-commission-${tokenId}`}>
          Lower your commission (%)
        </Label>
        <Input
          id={`lower-commission-${tokenId}`}
          inputMode="decimal"
          placeholder={currentPct}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={busy}
          className="border-border-default bg-bg-card"
        />
        {invalid && (
          <p className="text-xs text-status-error">
            Enter a value below {currentPct}%. Commission can only be lowered.
          </p>
        )}
      </div>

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

      <Button
        type="button"
        className="w-full"
        disabled={busy || !canSubmit}
        onClick={() => void runLower()}
      >
        {busy ? "Confirming…" : "Lower commission"}
      </Button>
    </>
  );

  if (embedded) {
    return <div className="space-y-3">{body}</div>;
  }

  return (
    <div className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4">
      {body}
    </div>
  );
}
