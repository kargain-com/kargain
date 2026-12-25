"use client";

import {
  commerceAdmissionEvmPacked,
  commerceAdmissionShowsDimmedControl,
  isCommerceAdmissionAvailable,
  isCommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";
import { useCommerceAdmission } from "@/hooks/use-commerce-admission";
import {
  useActiveAccount,
  connectedAddress,
  evmSwitchChainAvailability,
} from "@/hooks/use-active-account";
import { useActiveVerifierFact } from "@/hooks/use-active-verifier-fact";

import { useState, type ReactNode } from "react";

import { CommerceWriteRefusal } from "@/components/shell/commerce-write-refusal";
import { Button } from "@/components/ui/button";
import { useCommerceModeApproval } from "@/hooks/use-commerce-mode-approval";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { auctionTerminalMessage } from "@/lib/auction/auction-terminal-copy";
import {
  endsAtDateTimeAttr,
  formatAuctionAmount,
  formatAuctionCountdownSeconds,
} from "@/lib/auction/format-auction";
import type { AuctionRow } from "@/lib/auction/map-ponder-auction";
import {
  JUDGE_OUTCOME,
  SETTLEMENT_INSTANCE,
  deriveChallengeSurface,
  isAvailable,
  settlementWithdrawDisclosure,
  type ChallengeSnapshot,
} from "@/lib/challenge";
import { addressesMatch } from "@/lib/commerce/consignment";
import type { AscendingHoldSnapshot } from "@/lib/commerce/parse-ascending";
import {
  REVERSAL_ABANDONMENT_CONSEQUENCE,
  REVERSAL_NOT_HOLDER_COPY,
  REVERSAL_PENDING_BUYER_BODY,
  REVERSAL_REFUND_CLAIMS_DISCLOSURE,
  RELEASE_FUNDS_CONSEQUENCE,
  ascendingSettlementCopy,
  deriveAscendingSettlementActions,
  deriveAscendingSettlementState,
  isCompleteReversalActionable,
} from "@/lib/commerce/settlement-state";
import { AscendingConsignmentAbi } from "@/lib/contracts/abis.generated";
import {
  commerceConfirmedLabel,
  commerceConfirmedPanel,
} from "@/lib/design/instrument-classes";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import { commercialActive, nativeUnitOf } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wrongChainFromWagmi } from "@/lib/web3/evm-wagmi-chrome";
import { cn } from "@/lib/utils";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import type { CommerceAdmission } from "@/lib/web3/commerce-admission";

type Props = {
  chainId: number;
  tokenId: string;
  auction: AuctionRow;
  hold: AscendingHoldSnapshot | null;
  challenge: ChallengeSnapshot | null;
  /** Unix seconds from useNow. */
  now: number;
  /** Bond required to open a challenge on this lot. */
  challengeBond: bigint | undefined;
  /** Live `ownerOf` — `undefined` unread, `null` failed. */
  passportTokenOwner: string | null | undefined;
  /** Auction island UI state — S8/S9 terminal readouts. */
  auctionUiState: "SETTLED" | "S8" | "S9";
};

function formatHoldDate(sec: number): { label: string; dateTime: string } {
  const date = new Date(sec * 1000);
  return {
    label: date.toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    }),
    dateTime: date.toISOString(),
  };
}

export function AuctionSettlementPanel({
  chainId,
  tokenId,
  auction,
  hold,
  challenge,
  now,
  challengeBond,
  passportTokenOwner,
  auctionUiState,
}: Props) {
  const { account, switchChain } = useActiveAccount();
  const address = connectedAddress(account);
  const switchAvail = evmSwitchChainAvailability(account);

  const { writeContractAsync, isPending: isWriting } = useEvmWriteContract();
  const { runTx, awaitReceipt, busy, error, syncLagged } = useTxSync(chainId);
  const [txError, setTxError] = useState<string | null>(null);

  const confirmAdmission = useCommerceAdmission(
    "ascending_confirm_receipt",
    chainId,
  );
  const releaseAdmission = useCommerceAdmission(
    "ascending_release_funds",
    chainId,
  );
  const completeAdmission = useCommerceAdmission(
    "ascending_complete_reversal",
    chainId,
  );
  const abandonAdmission = useCommerceAdmission(
    "ascending_abandon_reversal",
    chainId,
  );
  const concludeAdmission = useCommerceAdmission(
    "ascending_conclude_challenge",
    chainId,
  );
  const withdrawAdmission = useCommerceAdmission(
    "ascending_withdraw_challenge",
    chainId,
  );
  const openAdmission = useCommerceAdmission("ascending_open_challenge", chainId);
  const judgeAdmission = useCommerceAdmission(
    "ascending_judge_challenge",
    chainId,
  );

  const confirmPacked = commerceAdmissionEvmPacked(confirmAdmission);
  const releasePacked = commerceAdmissionEvmPacked(releaseAdmission);
  const completePacked = commerceAdmissionEvmPacked(completeAdmission);
  const abandonPacked = commerceAdmissionEvmPacked(abandonAdmission);
  const concludePacked = commerceAdmissionEvmPacked(concludeAdmission);
  const withdrawPacked = commerceAdmissionEvmPacked(withdrawAdmission);
  const openPacked = commerceAdmissionEvmPacked(openAdmission);
  const judgePacked = commerceAdmissionEvmPacked(judgeAdmission);

  const wagmiChain = evmWagmiChain(chainId);
  const tid = BigInt(tokenId);
  const { isActiveVerifier } = useActiveVerifierFact({ chainId });

  const state = deriveAscendingSettlementState({ hold, challenge, nowSec: now });

  const {
    isApproved: modeApproved,
    step: approvalStep,
    ensureApproved,
  } = useCommerceModeApproval({
    mode: "ascending",
    chainId,
    tokenId,
    enabled: Boolean(
      completePacked &&
        (state === "REVERSAL_PENDING" || state === "REVERSAL_EXPIRED"),
    ),
  });

  const actions = deriveAscendingSettlementActions({
    state,
    hold,
    viewer: address,
    seller: auction.seller,
    agent: auction.agent,
    passportOwner: passportTokenOwner,
    modeApproved,
  });
  const challengeSurface = deriveChallengeSurface(SETTLEMENT_INSTANCE, {
    challenge,
    wallet: address,
    isActiveVerifier,
    buyer: hold?.buyer,
    seller: auction.seller,
    agent: auction.agent,
    subjectChallengeable: state === "HOLD",
    nowSec: now,
  });

  const isBuyer =
    Boolean(address && hold && addressesMatch(hold.buyer, address));
  const nativeUnit = nativeUnitOf(commercialActive(chainId)!);
  const grossLabel = hold
    ? formatAuctionAmount(hold.gross, auction.assetLabel, nativeUnit)
    : null;
  const bondLabel =
    challengeBond != null
      ? formatAuctionAmount(challengeBond, "ETH", nativeUnit)
      : null;
  const actionBusy = busy || isWriting;

  async function ensureChain(
    packed: NonNullable<ReturnType<typeof commerceAdmissionEvmPacked>>,
  ) {
    if (!wrongChainFromWagmi(true, packed.chainId, wagmiChain)) return true;
    if (!switchAvail.available) {
      throw new Error(`switchChain unavailable: ${switchAvail.cause}`);
    }
    if (!wagmiChain.ok) return false;
    await switchChain(wagmiChain.eip155);
    return true;
  }

  async function run(
    packed: ReturnType<typeof commerceAdmissionEvmPacked>,
    functionName:
      | "confirmReceipt"
      | "releaseFunds"
      | "completeReversal"
      | "abandonReversal"
      | "conclude"
      | "withdraw",
  ) {
    if (!packed) return;
    setTxError(null);
    try {
      if (!(await ensureChain(packed))) return;
      await runTx(() =>
        writeContractAsync({
          address: packed.modeAddress,
          abi: AscendingConsignmentAbi,
          functionName,
          args: [tid],
          chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
        }),
      );
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }

  async function onCompleteReversal() {
    if (!completePacked) return;
    setTxError(null);
    try {
      if (!(await ensureChain(completePacked))) return;
      await runTx(async () => {
        await ensureApproved(awaitReceipt);
        return writeContractAsync({
          address: completePacked.modeAddress,
          abi: AscendingConsignmentAbi,
          functionName: "completeReversal",
          args: [tid],
          chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
        });
      });
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }

  async function onOpenChallenge() {
    if (!openPacked || challengeBond == null) {
      setTxError("Challenge bond is still loading. Try again shortly.");
      return;
    }
    setTxError(null);
    try {
      if (!(await ensureChain(openPacked))) return;
      await runTx(() =>
        writeContractAsync({
          address: openPacked.modeAddress,
          abi: AscendingConsignmentAbi,
          functionName: "open",
          args: [tid],
          value: challengeBond,
          chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
        }),
      );
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }

  async function onJudge(outcome: 0 | 1) {
    if (!judgePacked) return;
    setTxError(null);
    try {
      if (!(await ensureChain(judgePacked))) return;
      await runTx(() =>
        writeContractAsync({
          address: judgePacked.modeAddress,
          abi: AscendingConsignmentAbi,
          functionName: "judge",
          args: [tid, outcome],
          chainId: wagmiChain.ok ? wagmiChain.chainId : undefined,
        }),
      );
    } catch (err) {
      setTxError(txErrorMessage(err));
    }
  }

  const feedback = (
    <>
      {(txError ?? error) && (
        <p className="font-sans text-sm text-status-error" role="alert">
          {txError ?? error}
        </p>
      )}
      {syncLagged && (
        <p role="status" className="font-sans text-xs text-text-tertiary">
          {TX_SYNC_LAG_ADVISORY}
        </p>
      )}
    </>
  );

  function writeSlot(
    admission: CommerceAdmission,
    available: boolean,
    disconnectedTitle: string,
    actionLabel: string,
    button: ReactNode,
  ) {
    if (!available) return null;
    if (isCommerceAdmissionAvailable(admission)) return button;
    if (!isCommerceAdmissionRefusal(admission)) return null;
    return (
      <CommerceWriteRefusal
        admission={admission}
        disconnectedTitle={disconnectedTitle}
        actionLabel={actionLabel}
      />
    );
  }

  // —— S9 withdrawn / recalled ——
  if (auctionUiState === "S9") {
    return (
      <div
        className="space-y-3 rounded-md border border-border-default bg-bg-surface p-4"
        role="status"
      >
        <p className="font-sans text-sm text-text-secondary">
          {auctionTerminalMessage(auction.phase)}
        </p>
      </div>
    );
  }

  // —— S8 released ——
  if (auctionUiState === "S8") {
    const fees = auction.settlement;
    const gross = fees
      ? formatAuctionAmount(fees.gross, auction.assetLabel, nativeUnit)
      : (grossLabel ?? "—");
    const net = fees
      ? formatAuctionAmount(fees.net, auction.assetLabel, nativeUnit)
      : "—";
    const agentFee = fees
      ? formatAuctionAmount(fees.agentFee, auction.assetLabel, nativeUnit)
      : "—";
    const platformFee = fees
      ? formatAuctionAmount(fees.platformFee, auction.assetLabel, nativeUnit)
      : "—";

    return (
      <div className={cn(commerceConfirmedPanel, "space-y-3")} role="status">
        <p className={cn("font-sans text-sm", commerceConfirmedLabel)}>
          Sale complete.{" "}
          <span className="font-mono tabular-nums">{gross}</span> split: seller{" "}
          <span className="font-mono tabular-nums">{net}</span> · agent{" "}
          <span className="font-mono tabular-nums">{agentFee}</span> · platform{" "}
          <span className="font-mono tabular-nums">{platformFee}</span>.
        </p>
        <p className="font-sans text-sm text-text-secondary">
          Payouts that could not reach a wallet wait under Claims. Vehicle
          re-registration happens off-chain — keep passport records updated
          after handover.
        </p>
      </div>
    );
  }

  if (state === "NONE" || !hold) return null;

  const protection = formatHoldDate(hold.protectionEndsAt);
  const protectionCountdown = formatAuctionCountdownSeconds(
    BigInt(hold.protectionEndsAt),
    now,
  );
  const protectionAttr = endsAtDateTimeAttr(BigInt(hold.protectionEndsAt));
  const challengeEndsAt =
    challengeSurface.windowEndsAt > 0 ? challengeSurface.windowEndsAt : null;

  const abandonment =
    hold.abandonmentDeadline > 0
      ? formatHoldDate(hold.abandonmentDeadline)
      : null;
  const abandonmentCountdown =
    hold.abandonmentDeadline > 0
      ? formatAuctionCountdownSeconds(BigInt(hold.abandonmentDeadline), now)
      : null;
  const abandonmentAttr =
    hold.abandonmentDeadline > 0
      ? endsAtDateTimeAttr(BigInt(hold.abandonmentDeadline))
      : null;

  const completeBlockedNotHolder =
    actions.completeReversal.status === "blocked" &&
    actions.completeReversal.cause === "not_holder";
  const showCompleteCta = isCompleteReversalActionable(actions.completeReversal);

  const writeAdmissions = [
    confirmAdmission,
    releaseAdmission,
    completeAdmission,
    abandonAdmission,
    openAdmission,
    judgeAdmission,
    concludeAdmission,
    withdrawAdmission,
  ];
  const sessionRefusal =
    writeAdmissions.find(
      (admission) =>
        isCommerceAdmissionRefusal(admission) &&
        !commerceAdmissionShowsDimmedControl(admission),
    ) ?? null;
  const unsupportedRefusal =
    writeAdmissions.find((admission) =>
      commerceAdmissionShowsDimmedControl(admission),
    ) ?? null;

  return (
    <div className="space-y-4 rounded-md border border-border-default bg-bg-surface p-4">
      {state === "REVERSAL_PENDING" && isBuyer ? (
        <div className="space-y-2">
          <p className="font-sans text-sm text-text-primary">
            {REVERSAL_PENDING_BUYER_BODY}
          </p>
          <p className="font-sans text-xs text-text-secondary">
            {REVERSAL_REFUND_CLAIMS_DISCLOSURE}
          </p>
        </div>
      ) : (
        <p className="font-sans text-sm text-text-primary">
          {ascendingSettlementCopy(state)}
        </p>
      )}

      {grossLabel && (
        <p className="font-mono text-sm tabular-nums text-text-primary">
          Held {grossLabel}
        </p>
      )}

      {state === "HOLD" && protectionAttr && (
        <p className="font-sans text-xs text-text-secondary">
          Releases in{" "}
          <time
            dateTime={protectionAttr}
            className="font-mono tabular-nums text-text-primary"
          >
            {protectionCountdown}
          </time>{" "}
          ·{" "}
          <time
            dateTime={protection.dateTime}
            className="font-mono tabular-nums text-text-primary"
          >
            {protection.label}
          </time>
        </p>
      )}

      {(state === "REVERSAL_PENDING" || state === "REVERSAL_EXPIRED") &&
        abandonment &&
        abandonmentAttr &&
        abandonmentCountdown != null && (
          <div className="space-y-1">
            <p className="font-sans text-xs text-text-secondary">
              {state === "REVERSAL_PENDING" ? (
                <>
                  Return by{" "}
                  <time
                    dateTime={abandonment.dateTime}
                    className="font-mono tabular-nums text-text-primary"
                  >
                    {abandonment.label}
                  </time>{" "}
                  (
                  <time
                    dateTime={abandonmentAttr}
                    className="font-mono tabular-nums text-text-primary"
                  >
                    {abandonmentCountdown}
                  </time>{" "}
                  left). {REVERSAL_ABANDONMENT_CONSEQUENCE}
                </>
              ) : (
                <>
                  Abandonment deadline{" "}
                  <time
                    dateTime={abandonment.dateTime}
                    className="font-mono tabular-nums text-text-primary"
                  >
                    {abandonment.label}
                  </time>{" "}
                  has passed. Anyone can abandon the reversal and the seller is
                  paid as though the challenge had failed.
                </>
              )}
            </p>
          </div>
        )}

      {state === "REVERSAL_PENDING" &&
        isBuyer &&
        completeBlockedNotHolder && (
          <p className="font-sans text-sm text-text-secondary" role="status">
            {REVERSAL_NOT_HOLDER_COPY}
          </p>
        )}

      {challenge && challengeEndsAt != null && (
        <p className="font-sans text-xs text-status-error">
          Challenge window ends{" "}
          <time
            dateTime={formatHoldDate(challengeEndsAt).dateTime}
            className="font-mono tabular-nums"
          >
            {formatHoldDate(challengeEndsAt).label}
          </time>
        </p>
      )}

      {sessionRefusal && isCommerceAdmissionRefusal(sessionRefusal) ? (
        <CommerceWriteRefusal
          admission={sessionRefusal}
          disconnectedTitle="Connect your wallet to act on this settlement."
        />
      ) : unsupportedRefusal &&
        isCommerceAdmissionRefusal(unsupportedRefusal) &&
        !writeAdmissions.some(isCommerceAdmissionAvailable) ? (
        <CommerceWriteRefusal
          admission={unsupportedRefusal}
          disconnectedTitle="Connect your wallet to act on this settlement."
        />
      ) : (
        <>
          {feedback}

          {writeSlot(
            confirmAdmission,
            actions.confirmReceipt.status === "available",
            "Connect your wallet to confirm receipt.",
            "Confirm receipt",
            <Button
              type="button"
              className="w-full"
              disabled={actionBusy || confirmPacked == null}
              onClick={() => void run(confirmPacked, "confirmReceipt")}
            >
              {actionBusy ? "Confirming…" : "Confirm receipt"}
            </Button>,
          )}

          {writeSlot(
            releaseAdmission,
            actions.releaseFunds.status === "available",
            "Connect your wallet to release payment.",
            "Release payment",
            <div className="space-y-2">
              <p className="font-sans text-xs text-text-secondary">
                {RELEASE_FUNDS_CONSEQUENCE}
              </p>
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                disabled={actionBusy || releasePacked == null}
                onClick={() => void run(releasePacked, "releaseFunds")}
              >
                {actionBusy ? "Confirming…" : "Release payment"}
              </Button>
            </div>,
          )}

          {writeSlot(
            completeAdmission,
            showCompleteCta,
            "Connect your wallet to return the passport.",
            "Return passport and refund",
            <Button
              type="button"
              className="w-full"
              disabled={actionBusy || completePacked == null}
              onClick={() => void onCompleteReversal()}
            >
              {actionBusy
                ? approvalStep === "approving" || modeApproved !== true
                  ? "Approving passport…"
                  : "Confirming…"
                : "Return passport and refund"}
            </Button>,
          )}

          {writeSlot(
            abandonAdmission,
            actions.abandonReversal.status === "available",
            "Connect your wallet to abandon the reversal.",
            "Abandon reversal",
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled={actionBusy || abandonPacked == null}
              onClick={() => void run(abandonPacked, "abandonReversal")}
            >
              {actionBusy ? "Confirming…" : "Abandon reversal"}
            </Button>,
          )}

          {writeSlot(
            openAdmission,
            isAvailable(challengeSurface.open),
            "Connect your wallet to open a challenge.",
            bondLabel ? `Open challenge (${bondLabel})` : "Open challenge",
            <div className="space-y-2 border-t border-border-default pt-3">
              <p className="font-sans text-xs text-text-secondary">
                {challengeSurface.openDisclosure}
              </p>
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                disabled={
                  actionBusy || openPacked == null || challengeBond == null
                }
                onClick={() => void onOpenChallenge()}
              >
                {actionBusy
                  ? "Confirming…"
                  : bondLabel
                    ? `Open challenge (${bondLabel})`
                    : "Open challenge"}
              </Button>
            </div>,
          )}

          {writeSlot(
            withdrawAdmission,
            isAvailable(challengeSurface.withdraw),
            "Connect your wallet to withdraw the challenge.",
            "Withdraw challenge",
            <div className="space-y-2 border-t border-border-default pt-3">
              <p className="font-sans text-xs text-text-secondary">
                {settlementWithdrawDisclosure(hold?.frozenRemaining)}
              </p>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={actionBusy || withdrawPacked == null}
                onClick={() => void run(withdrawPacked, "withdraw")}
              >
                {actionBusy ? "Confirming…" : "Withdraw challenge"}
              </Button>
            </div>,
          )}

          {writeSlot(
            concludeAdmission,
            isAvailable(challengeSurface.conclude),
            "Connect your wallet to conclude the challenge.",
            "Conclude challenge",
            <div className="space-y-2 border-t border-border-default pt-3">
              <p className="font-sans text-xs text-text-secondary">
                {challengeSurface.terminals.expired.concludeCopy}
              </p>
              <Button
                type="button"
                className="w-full"
                disabled={actionBusy || concludePacked == null}
                onClick={() => void run(concludePacked, "conclude")}
              >
                {actionBusy ? "Confirming…" : "Conclude challenge"}
              </Button>
            </div>,
          )}

          {writeSlot(
            judgeAdmission,
            isAvailable(challengeSurface.judge),
            "Connect your wallet to judge this challenge.",
            "Uphold challenge",
            <div className="space-y-3 border-t border-border-default pt-3">
              <p className="font-sans text-sm text-text-secondary">
                Judge this challenge as an independent active KarPro. You are not
                the buyer, seller, agent, or challenger.
              </p>
              <div className="space-y-2">
                <p className="font-sans text-xs text-text-secondary">
                  {challengeSurface.terminals.upheld.judgeCopy}
                </p>
                <Button
                  type="button"
                  className="w-full"
                  disabled={actionBusy || judgePacked == null}
                  onClick={() => void onJudge(JUDGE_OUTCOME.Upheld)}
                >
                  {actionBusy ? "Confirming…" : "Uphold challenge"}
                </Button>
              </div>
              <div className="space-y-2">
                <p className="font-sans text-xs text-text-secondary">
                  {challengeSurface.terminals.rejected.judgeCopy}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full"
                  disabled={actionBusy || judgePacked == null}
                  onClick={() => void onJudge(JUDGE_OUTCOME.Rejected)}
                >
                  {actionBusy ? "Confirming…" : "Reject challenge"}
                </Button>
              </div>
            </div>,
          )}

          {challengeSurface.exclusionCopy &&
            challenge &&
            !isAvailable(challengeSurface.judge) &&
            challengeSurface.phase === "active" && (
              <p className="font-sans text-xs text-text-secondary">
                {challengeSurface.exclusionCopy}
              </p>
            )}
        </>
      )}
    </div>
  );
}
