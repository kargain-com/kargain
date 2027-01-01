"use client";

/**
 * Chain-sourced pause for one mode. Never reads the indexer — a lagging
 * projection that says bidding is open into a paused contract is worse than
 * silence. Dual-VM plan lives in the lib owner.
 */

import { useEffect, useState } from "react";

import {
  planCommerceModePausedReads,
  resolveCommerceModePaused,
  type CommerceModePausedPlan,
} from "@/lib/commerce/commerce-mode-paused";
import type { CommerceMode } from "@/lib/commerce/mode";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";

const STALE_MS = 15_000;

export function useCommerceModePaused(input: {
  mode: CommerceMode;
  chainId: number;
  enabled?: boolean;
}): {
  paused: boolean | undefined;
  isPending: boolean;
  refetch: () => void;
} {
  const { mode, chainId, enabled = true } = input;
  const depsKey = `${mode}:${chainId}:${enabled ? "1" : "0"}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    plan: CommerceModePausedPlan;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void planCommerceModePausedReads({ mode, chainId }).then((plan) => {
      if (!cancelled) setSnapshot({ key: depsKey, plan });
    });
    return () => {
      cancelled = true;
    };
  }, [mode, chainId, depsKey, enabled]);

  const planning = enabled && (snapshot == null || snapshot.key !== depsKey);
  const plan = planning ? null : snapshot?.plan ?? null;
  const contracts = plan != null && plan.ok ? plan.contracts : [];

  const reads = useKeyedReadContracts({
    contracts,
    query: {
      enabled: enabled && contracts.length > 0,
      staleTime: STALE_MS,
    },
  });

  const resolved = resolveCommerceModePaused({
    plan,
    planning,
    entry: (key) => reads.entry(key),
  });

  return {
    paused: resolved.paused,
    isPending: resolved.isPending || reads.isPending,
    refetch: () => {
      void reads.refetch();
    },
  };
}
