"use client";

import { useMemo } from "react";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

import {
  buildOnChainAuction,
  buildOnChainHold,
  type OnChainAuction,
  type OnChainHold,
} from "@/lib/auction/parse-on-chain-auction";
import {
  parseChallenge,
  type ChallengeSnapshot,
} from "@/lib/challenge";
import {
  parseCompensationForm,
  type CompensationForm,
} from "@/lib/commerce/denomination";
import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import {
  parseAscendingHold,
  type AscendingHoldSnapshot,
} from "@/lib/commerce/parse-ascending";
import { AscendingConsignmentAbi } from "@/lib/contracts/abis.generated";
import { usePassportHolder } from "@/hooks/use-passport-holder";
import { passportHolderOwnerAddress } from "@/lib/passport/passport-holder";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";

const STALE_MS = 30_000;
const CONFIG_STALE_MS = 300_000;

const PER_TOKEN = [
  "consignmentPhase",
  "consignmentSellerOf",
  "consignmentAgentOf",
  "consignmentCommissionBpsOf",
  "consignmentCompensationFormOf",
  "mandateAsset",
  "consignmentPriceOf",
  "consignmentFloorOf",
  "auctionDuration",
  "consignmentOpenedAt",
  "auctionEndsAt",
  "auctionHighestBidder",
  "auctionHighestBid",
  "auctionMinIncrementBps",
  "auctionExtensionWindow",
  "holdBuyer",
  "holdGross",
  "holdProtectionEndsAt",
  "holdReversalPending",
  "holdAbandonmentDeadline",
  "challengeOpenedAt",
  "challengeBondAmount",
  "challengeWindowDuration",
  "recallRequestTimestamp",
  "isBinding",
  "holdFrozenRemaining",
  "challengeChallenger",
  "auctionProtectionWindow",
] as const;

type UseAuctionChainReadsArgs = {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
};

/**
 * Batched `AscendingConsignment` reads for one lot: consignment slot,
 * snapshotted auction terms, settlement hold and the BondedChallenge opened
 * against it. Fails closed when the mode is not deployed on this chain.
 */
export function useAuctionChainReads({
  chainId,
  tokenId,
  enabled = true,
}: UseAuctionChainReadsArgs) {
  const mode = commerceModeEvmAddress("ascending", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmi.ok ? wagmi.chainId : undefined
  const tokenIdBig = useMemo(() => {
    try {
      return BigInt(tokenId);
    } catch {
      return 0n;
    }
  }, [tokenId]);

  const readsEnabled = Boolean(enabled && mode && tokenId && wc != null);

  const contracts = useMemo(() => {
    if (!readsEnabled || !mode || wc == null) return [];
    return [
      ...PER_TOKEN.map((functionName) => ({
        key: functionName,
        address: mode,
        abi: AscendingConsignmentAbi,
        functionName,
        args: [tokenIdBig] as const,
        chainId: wc,
      })),
      {
        key: "paused" as const,
        address: mode,
        abi: AscendingConsignmentAbi,
        functionName: "paused",
        args: [] as const,
        chainId: wc,
      },
      {
        // S30 config getter — pre-open settlement challenge window (not per-subject).
        key: "windowDuration" as const,
        address: mode,
        abi: AscendingConsignmentAbi,
        functionName: "windowDuration",
        args: [] as const,
        chainId: wc,
      },
    ];
  }, [readsEnabled, mode, tokenIdBig, wc]);

  const reads = useKeyedReadContracts({
    contracts,
    query: {
      enabled: readsEnabled,
      staleTime: STALE_MS,
      // Snapshotted terms are immutable for the life of the lot; the batch
      // still shares a 30s staleTime for the live bid fields.
      gcTime: CONFIG_STALE_MS,
    },
  });

  const { holder: passportHolder } = usePassportHolder({
    namespace: chainId,
    tokenId,
    enabled,
  });

  const auction: OnChainAuction | null = buildOnChainAuction({
    phase: reads.asNumber("consignmentPhase"),
    seller: reads.asString("consignmentSellerOf"),
    agent: reads.asString("consignmentAgentOf"),
    commissionBps: reads.asNumber("consignmentCommissionBpsOf"),
    asset: reads.asString("mandateAsset"),
    reserve: reads.asBigint("consignmentPriceOf"),
    floor: reads.asBigint("consignmentFloorOf"),
    duration: reads.asBigint("auctionDuration"),
    openedAt: reads.asBigint("consignmentOpenedAt"),
    endsAt: reads.asBigint("auctionEndsAt"),
    highestBidder: reads.asString("auctionHighestBidder"),
    highestBid: reads.asBigint("auctionHighestBid"),
  });

  const hold: OnChainHold | null = buildOnChainHold({
    buyer: reads.asString("holdBuyer"),
    gross: reads.asBigint("holdGross"),
    protectionEndsAt: reads.asBigint("holdProtectionEndsAt"),
    reversalPending: reads.get("holdReversalPending") === true,
    abandonmentDeadline: reads.asBigint("holdAbandonmentDeadline"),
    challengeOpenedAt: reads.asBigint("challengeOpenedAt"),
    challengeBond: reads.asBigint("challengeBondAmount"),
  });

  const holdSnapshot: AscendingHoldSnapshot | null = parseAscendingHold({
    buyer: reads.asString("holdBuyer"),
    gross: reads.asBigint("holdGross"),
    protectionEndsAt: reads.asBigint("holdProtectionEndsAt"),
    frozenRemaining: reads.asBigint("holdFrozenRemaining"),
    reversalPending: reads.get("holdReversalPending") === true,
    abandonmentDeadline: reads.asBigint("holdAbandonmentDeadline"),
  });

  const challenge: ChallengeSnapshot | null = parseChallenge(tokenId, {
    challenger: reads.asString("challengeChallenger"),
    bondAmount: reads.asBigint("challengeBondAmount"),
    windowDuration: reads.asBigint("challengeWindowDuration"),
    openedAt: reads.asBigint("challengeOpenedAt"),
  });

  const phaseEntry = reads.entry("consignmentPhase");
  let chainAuctionRead: "pending" | "success" | "failure" = "pending";
  if (!readsEnabled) {
    chainAuctionRead = "pending";
  } else if (phaseEntry != null) {
    switch (phaseEntry.status) {
      case "success":
        chainAuctionRead = "success";
        break;
      case "refused":
        chainAuctionRead = "failure";
        break;
      case "pending":
        chainAuctionRead = "pending";
        break;
      default: {
        const _exhaustive: never = phaseEntry;
        void _exhaustive;
      }
    }
  }

  const commerceReadResolved =
    reads.entry("consignmentPhase")?.status === "success" &&
    reads.entry("holdBuyer")?.status === "success";

  const pausedRaw = reads.get("paused");
  const formRaw = reads.get("consignmentCompensationFormOf");
  const compensationForm: CompensationForm | undefined =
    formRaw == null
      ? undefined
      : (parseCompensationForm(Number(formRaw)) ?? undefined);

  /** Current NFT holder; `undefined` unread, `null` failed/missing. */
  const passportTokenOwner: string | null | undefined =
    passportHolder.status === "pending" || passportHolder.status === "in_transit"
      ? undefined
      : passportHolder.status === "known" || passportHolder.status === "projection"
        ? passportHolderOwnerAddress(passportHolder) ?? null
        : null;

  return {
    /** True when an EVM hex mode address exists and chain reads are planned. */
    evmReadsPlanned: readsEnabled,
    chainAuctionRead,
    chainHasAuction: auction != null,
    auction,
    hold,
    /** Settlement hold in commerce shape — drives the settlement panel. */
    holdSnapshot,
    /** BondedChallenge opened against this lot, when any. */
    challenge,
    /** Live holder on the passport for this token (reversal holder check). */
    passportTokenOwner,
    minIncrementBps: reads.asNumber("auctionMinIncrementBps"),
    extensionWindow: reads.asBigint("auctionExtensionWindow"),
    /** Lot snapshotted protection length (seconds) — not live mode bounds. */
    protectionWindow: reads.asBigint("auctionProtectionWindow"),
    paused: pausedRaw == null ? undefined : pausedRaw === true,
    /** Recall request timestamp — owner cooldown before `forceRecall`. */
    returnRequestedAt: reads.asBigint("recallRequestTimestamp"),
    /** Snapshotted consignment floor (owner concession). */
    floor: reads.asBigint("consignmentFloorOf"),
    compensationForm,
    commissionBps: reads.asNumber("consignmentCommissionBpsOf"),
    isBinding: reads.get("isBinding") === true,
    settlementDisputeBond: reads.asBigint("challengeBondAmount"),
    settlementHold: reads.asBigint("holdProtectionEndsAt"),
    /**
     * Open-challenge window when live; else S30 config `windowDuration()`.
     * Never invent a TS deploy constant.
     */
    disputeResolutionTimeout: (() => {
      const open = reads.asBigint("challengeWindowDuration");
      if (open != null && open > 0n) return open;
      return reads.asBigint("windowDuration");
    })(),
    /** Pre-open BondedChallenge config window (Ascending `windowDuration()`). */
    challengeConfigWindow: reads.asBigint("windowDuration"),
    commerceReadResolved,
    refetch: reads.refetch,
    isFetching: reads.isFetching,
    isPending: readsEnabled && reads.isPending,
  };
}
