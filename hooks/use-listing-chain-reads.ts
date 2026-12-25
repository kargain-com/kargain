"use client";

import { useMemo } from "react";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

import {
  parseCompensationForm,
  parseDenominationKind,
  type CompensationForm,
  type DenominationKind,
} from "@/lib/commerce/denomination";
import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import type { ChainListingRead } from "@/lib/marketplace/effective-listing";
import {
  buildOnChainListing,
  type OnChainListingRow,
} from "@/lib/marketplace/parse-on-chain-listing";
import { decodeSettlementNote } from "@/lib/marketplace/settlement-note";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";

const STALE_MS = 15_000;

/**
 * Batched `FixedPriceConsignment` reads for one token: consignment slot,
 * recall cooldown timestamp and the seller settlement note. Fails closed when
 * the mode is not deployed on this chain.
 */
export function useListingChainReads(input: {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}) {
  const { chainId, tokenId, enabled = true } = input;
  const market = commerceModeEvmAddress("fixedPrice", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmi.ok ? wagmi.chainId : undefined

  const tid = useMemo(() => {
    try {
      return BigInt(tokenId);
    } catch {
      return 0n;
    }
  }, [tokenId]);

  const readsEnabled = Boolean(enabled && market && tokenId && wc != null);

  const contracts = useMemo(() => {
    if (!readsEnabled || !market || wc == null) return [];
    const perToken = (
      [
        "consignmentPhase",
        "consignmentSellerOf",
        "consignmentPriceOf",
        "consignmentDenominationOf",
        "consignmentAssetOf",
        "consignmentFloorOf",
        "consignmentCompensationFormOf",
        "consignmentCommissionBpsOf",
        "consignmentAgentOf",
        "recallRequestTimestamp",
        "settlementNotes",
      ] as const
    ).map((functionName) => ({
      key: functionName,
      address: market,
      abi: FixedPriceConsignmentAbi,
      functionName,
      args: [tid] as const,
      chainId: wc,
    }));
    return [
      ...perToken,
      {
        key: "paused" as const,
        address: market,
        abi: FixedPriceConsignmentAbi,
        functionName: "paused" as const,
        args: [] as const,
        chainId: wc,
      },
    ];
  }, [readsEnabled, market, tid, wc]);

  const reads = useKeyedReadContracts({
    contracts,
    query: { enabled: readsEnabled, staleTime: STALE_MS },
  });

  const phaseEntry = reads.entry("consignmentPhase");
  let chainListingRead: ChainListingRead = "pending";
  if (phaseEntry != null) {
    switch (phaseEntry.status) {
      case "success":
        chainListingRead = "success";
        break;
      case "refused":
        chainListingRead = "failure";
        break;
      case "pending":
        chainListingRead = "pending";
        break;
      default: {
        const _exhaustive: never = phaseEntry;
        void _exhaustive;
      }
    }
  }

  const denominationRaw = reads.get("consignmentDenominationOf");
  const denominationKindRaw = (() => {
    if (denominationRaw == null) return undefined;
    if (Array.isArray(denominationRaw)) return denominationRaw[0];
    if (typeof denominationRaw === "object" && "kind" in denominationRaw) {
      return (denominationRaw as { kind?: number }).kind;
    }
    return undefined;
  })();
  const currencyCode = (() => {
    if (denominationRaw == null) return undefined;
    if (Array.isArray(denominationRaw)) return String(denominationRaw[1] ?? "");
    if (
      typeof denominationRaw === "object" &&
      "currencyCode" in denominationRaw
    ) {
      return (denominationRaw as { currencyCode?: string }).currencyCode;
    }
    return undefined;
  })();
  const denominationKind: DenominationKind | null | undefined =
    denominationKindRaw == null
      ? undefined
      : parseDenominationKind(Number(denominationKindRaw));

  const phaseRaw = reads.get("consignmentPhase");
  const listing: OnChainListingRow | null = buildOnChainListing({
    phase: phaseRaw == null ? undefined : Number(phaseRaw),
    seller: reads.asString("consignmentSellerOf"),
    price: reads.asBigint("consignmentPriceOf"),
    currencyCode,
    denominationKind,
    asset: reads.asString("consignmentAssetOf"),
  });

  const agentRaw = reads.get("consignmentAgentOf");
  const pausedRaw = reads.get("paused");
  const formRaw = reads.get("consignmentCompensationFormOf");
  const compensationForm: CompensationForm | null | undefined =
    formRaw == null ? undefined : parseCompensationForm(Number(formRaw));

  return {
    /** True when an EVM hex mode address exists and chain reads are planned. */
    evmReadsPlanned: readsEnabled,
    listing,
    chainListingRead,
    agent: typeof agentRaw === "string" ? (agentRaw as `0x${string}`) : undefined,
    asset: reads.asString("consignmentAssetOf") as `0x${string}` | undefined,
    floor: reads.asBigint("consignmentFloorOf"),
    denominationKind:
      denominationKind === null ? undefined : denominationKind,
    currencyCode:
      typeof currencyCode === "string" ? currencyCode : undefined,
    compensationForm:
      compensationForm === null ? undefined : compensationForm,
    commissionBps: reads.asNumber("consignmentCommissionBpsOf"),
    recallRequestedAt: reads.asBigint("recallRequestTimestamp"),
    settlementNote: decodeSettlementNote(reads.get("settlementNotes")).trim(),
    /** Mode-level G3 pause — chain only; `undefined` while unread/failed. */
    paused: pausedRaw == null ? undefined : pausedRaw === true,
    isLoading: readsEnabled && reads.isLoading,
    refetch: reads.refetch,
  };
}
