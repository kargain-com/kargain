"use client";

/**
 * Buyer funds for a listed lot: allowance, ERC-20 balance, native balance.
 * The mode spender stays inside this hook; callers receive amounts only.
 */

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";
import { erc20Abi } from "viem";
import { useBalance, useReadContract } from "wagmi";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

export function useListingBuyFunds(input: {
  chainId: number;
  asset: `0x${string}` | undefined;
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
  const address =
    connected != null && isEvmHexAddress(connected) ? connected : undefined;
  const market = commerceModeEvmAddress("fixedPrice", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);

  const {
    data: allowance,
    isLoading: isAllowanceLoading,
    refetch: refetchAllowance,
  } = useReadContract({
    address: asset,
    abi: erc20Abi,
    functionName: "allowance",
    args: address && market ? [address, market] : undefined,
    chainId: wc,
    query: {
      enabled: Boolean(asset && !isNative && address && market && wc != null),
    },
  });

  const { data: erc20Balance } = useReadContract({
    address: asset,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: wc,
    query: {
      enabled: Boolean(asset && !isNative && address && wc != null),
    },
  });

  const { data: nativeBalance } = useBalance({
    address,
    chainId: wc,
    query: { enabled: Boolean(address && isNative && wc != null) },
  });

  return {
    allowance,
    isAllowanceLoading,
    refetchAllowance,
    erc20Balance,
    nativeBalance,
  };
}
