"use client";

/**
 * Bidder funds for one lot: native/USDC balances and USDC allowance to the
 * ascending mode. The mode spender stays inside this hook.
 */

import { useActiveAccount, connectedAddress } from "@/hooks/use-active-account";
import { useBalance, useReadContract } from "wagmi";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { isZeroAddress } from "@/lib/commerce/consignment";
import type { AuctionRow } from "@/lib/auction/map-ponder-auction";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

const ERC20_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

export function useAuctionBidFunds(input: {
  chainId: number;
  auction: AuctionRow;
}): {
  ethBalance: { value: bigint } | undefined;
  usdc: `0x${string}` | undefined;
  isUsdcAuction: boolean;
  usdcBalance: bigint | undefined;
  usdcAllowance: bigint | undefined;
  refetchUsdcBalance: () => Promise<unknown>;
  refetchUsdcAllowance: () => Promise<unknown>;
} {
  const { chainId, auction } = input;
  const { account } = useActiveAccount();
  const connected = connectedAddress(account);
  const address =
    connected != null && isEvmHexAddress(connected) ? connected : undefined;
  const mode = commerceModeEvmAddress("ascending", chainId);
  const wagmiChain = evmWagmiChain(chainId);
  const wc = wagmiChain.ok ? wagmiChain.chainId : undefined;
  const isUsdcAuction = auction.assetLabel === "USDC";
  const usdc =
    isUsdcAuction &&
    auction.asset.startsWith("0x") &&
    !isZeroAddress(auction.asset)
      ? (auction.asset as `0x${string}`)
      : undefined;

  const { data: ethBalance } = useBalance({
    address,
    chainId: wc,
    query: { enabled: Boolean(address && mode && !isUsdcAuction) },
  });

  const { data: usdcBalance, refetch: refetchUsdcBalance } = useReadContract({
    address: usdc,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: wc,
    query: { enabled: Boolean(address && usdc && isUsdcAuction) },
  });

  const { data: usdcAllowance, refetch: refetchUsdcAllowance } = useReadContract({
    address: usdc,
    abi: ERC20_ABI,
    functionName: "allowance",
    args:
      address && mode
        ? [address, mode]
        : undefined,
    chainId: wc,
    query: { enabled: Boolean(address && usdc && mode && isUsdcAuction) },
  });

  return {
    ethBalance,
    usdc,
    isUsdcAuction,
    usdcBalance,
    usdcAllowance,
    refetchUsdcBalance,
    refetchUsdcAllowance,
  };
}
