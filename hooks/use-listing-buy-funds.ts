"use client";

/**
 * Buyer funds for a listed lot: allowance, ERC-20 balance, native balance.
 * The mode spender stays inside this hook; callers receive amounts only.
 */

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";
import { useQuery } from "@tanstack/react-query";
import { erc20Abi } from "viem";
import { useBalance, useReadContract } from "wagmi";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import { fetchProductSvmBalance } from "@/lib/web3/svm-rpc";

export function useListingBuyFunds(input: {
  chainId: number;
  asset: string | undefined;
  isNative: boolean;
}): {
  allowance: bigint | undefined;
  isAllowanceLoading: boolean;
  refetchAllowance: () => Promise<unknown>;
  erc20Balance: bigint | undefined;
  nativeBalance: { value: bigint } | undefined;
} {
  const { chainId, asset, isNative } = input;
  const { account } = useActiveAccount();
  const connected = connectedAddress(account);
  const evmAddress =
    connected != null && isEvmHexAddress(connected) ? connected : undefined;
  const address = evmAddress;
  const evmAsset = asset != null && isEvmHexAddress(asset) ? asset : undefined;
  const market = commerceModeEvmAddress("fixedPrice", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const svmNativeEnabled = Boolean(
    connected != null && isNative && wc == null && !isEvmHexAddress(connected),
  );
  const svmBalance = useQuery({
    queryKey: ["svm-native-balance", chainId, connected ?? ""],
    queryFn: async (): Promise<bigint | null> => {
      if (connected == null) return null;
      const result = await fetchProductSvmBalance(connected);
      if (!result.ok) return null;
      return result.lamports;
    },
    enabled: svmNativeEnabled,
  });

  const {
    data: allowance,
    isLoading: isAllowanceLoading,
    refetch: refetchAllowance,
  } = useReadContract({
    address: evmAsset,
    abi: erc20Abi,
    functionName: "allowance",
    args: address && market ? [address, market] : undefined,
    chainId: wc,
    query: {
      enabled: Boolean(
        asset &&
          isEvmHexAddress(asset) &&
          !isNative &&
          address &&
          market &&
          wc != null,
      ),
    },
  });

  const { data: erc20Balance } = useReadContract({
    address: evmAsset,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: wc,
    query: {
      enabled: Boolean(
        asset && isEvmHexAddress(asset) && !isNative && address && wc != null,
      ),
    },
  });

  const { data: nativeBalance } = useBalance({
    address,
    chainId: wc,
    query: { enabled: Boolean(address && isNative && wc != null) },
  });

  const svmNative =
    svmBalance.data != null ? { value: svmBalance.data } : undefined;

  return {
    allowance,
    isAllowanceLoading,
    refetchAllowance,
    erc20Balance,
    nativeBalance: nativeBalance ?? svmNative,
  };
}
