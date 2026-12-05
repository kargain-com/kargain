"use client";

import { useQuery } from "@tanstack/react-query";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { karProOnChainReadsEnabled, wagmiWriteUnionId, eip155WhenWagmiOk } from "@/lib/web3/evm-wagmi-chrome";

import type { KarProVerifierProfile } from "@/lib/verifier/verifier-profile-types";
import {
  buildKarProProfileFromChain,
  resolveKarProJoinedAt,
  resolveKarProSlugFromMetadataUri,
} from "@/lib/kar-pro/kar-pro-verifier-profile";
import { proPassTokenIdFromAddress } from "@/lib/kar-pro/pro-pass-token-id";
import { KarProPassAbi, KarProStakingAbi } from "@/lib/contracts/abis.generated";
import {
  karProPassAddress,
  karProStakingAddress,
} from "@/lib/web3/deployment-addresses";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";
import { indexerQueryKey } from "@/lib/web3/indexer-query-keys";

export function useKarProOnChainProfile(
  address: `0x${string}` | undefined,
  enabled: boolean,
  chainId: number | undefined,
): { profile: KarProVerifierProfile | null; isLoading: boolean } {
  const wagmiChain = evmWagmiChain(chainId);
  const wc = chainId != null ? wagmiWriteUnionId(wagmiChain) : undefined;
  const eip155 = eip155WhenWagmiOk(wagmiChain);
  const proPass = eip155 != null ? karProPassAddress(eip155) : undefined;
  const staking = eip155 != null ? karProStakingAddress(eip155) : undefined;
  const readsEnabled = karProOnChainReadsEnabled({
    enabled,
    address,
    chainId,
    proPassConfigured: Boolean(proPass),
    stakingConfigured: Boolean(staking),
    wagmi: wagmiChain,
  });

  const passTokenId = address ? proPassTokenIdFromAddress(address) : 0n;

  const reads = useKeyedReadContracts({
    contracts: readsEnabled
      ? [
          {
            key: "passData" as const,
            address: proPass!,
            abi: KarProPassAbi,
            functionName: "getProPassData" as const,
            args: [passTokenId] as const,
            chainId: wc!,
          },
          {
            key: "stake" as const,
            address: staking!,
            abi: KarProStakingAbi,
            functionName: "stakes" as const,
            args: [address!] as const,
            chainId: wc!,
          },
        ]
      : [],
    query: { enabled: readsEnabled },
  });

  const passEntry = reads.entry("passData");
  const stakeEntry = reads.entry("stake");
  const passData =
    passEntry?.status === "success"
      ? (passEntry.result as readonly [string, number, string, string, bigint])
      : undefined;
  const stakeData =
    stakeEntry?.status === "success"
      ? (stakeEntry.result as readonly [
          `0x${string}`,
          bigint,
          bigint,
          boolean,
          bigint,
        ])
      : undefined;

  const passHolder = passData?.[0];
  const category = passData?.[1];
  const name = passData?.[2];
  const metadataURI = passData?.[3];
  const issuedAtTimestamp = passData?.[4];
  const stakeActive = stakeData?.[3] === true;
  const hasPass =
    Boolean(
      passHolder &&
        passHolder !== "0x0000000000000000000000000000000000000000",
    ) &&
    typeof category === "number" &&
    typeof name === "string" &&
    typeof metadataURI === "string";

  const chainFieldsReady =
    readsEnabled && !reads.isPending && hasPass && stakeActive;

  const { data: slug, isPending: slugPending } = useQuery({
    queryKey: indexerQueryKey(
      "kar-pro-slug",
      chainId ?? "unresolved",
      metadataURI,
    ),
    queryFn: () => {
      if (chainId == null) {
        throw new Error("kar-pro slug read requires a resolved network");
      }
      return resolveKarProSlugFromMetadataUri(metadataURI!, chainId);
    },
    enabled:
      chainFieldsReady && chainId != null && Boolean(metadataURI?.trim()),
    staleTime: 60_000,
  });

  if (!readsEnabled) {
    return { profile: null, isLoading: false };
  }

  if (reads.isPending) {
    return { profile: null, isLoading: true };
  }

  if (!hasPass || !stakeActive || !address) {
    return { profile: null, isLoading: false };
  }

  const slugLoading = Boolean(metadataURI?.trim()) && slugPending;

  if (slugLoading) {
    return { profile: null, isLoading: true };
  }

  const joinedAt = resolveKarProJoinedAt(stakeData?.[2], issuedAtTimestamp);

  return {
    profile: buildKarProProfileFromChain({
      chainId: chainId!,
      address,
      category,
      name,
      metadataURI,
      joinedAt,
      slug: slug ?? "",
    }),
    isLoading: false,
  };
}
