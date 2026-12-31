/**
 * Dual-VM fixed-price sale quote. EVM: quoteBuy + consignmentAssetOf.
 * SVM checkout uses the listing lot price from the commerce-facts batch —
 * this owner does not fetch the lot a second time.
 */

import { commerceModeEvmAddress, resolveCommerceMode } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { commercialActive, type CommercialRegistry } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import type { KeyedContract, KeyedEntry } from "@/lib/web3/keyed-multicall";

export const LISTING_QUOTE_KEY = "quoteBuy" as const;
export const LISTING_QUOTE_ASSET_KEY = "consignmentAssetOf" as const;

export type ListingSaleQuotePlan =
  | { ok: true; vm: "evm" | "svm"; contracts: readonly KeyedContract[] }
  | { ok: true; vm: null; contracts: readonly [] }
  | { ok: false; cause: "invalid_token_id" | "pda_failed"; detail: string };

export type ListingSaleQuoteResolved = {
  quote: bigint | undefined;
  asset: string | undefined;
  quotePending: boolean;
  quoteUnavailable: boolean;
};

export async function planListingSaleQuoteReads(args: {
  chainId: number;
  tokenId: string;
  registry?: CommercialRegistry;
}): Promise<ListingSaleQuotePlan> {
  const stack = commercialActive(args.chainId, args.registry);
  if (stack == null) {
    return { ok: true, vm: null, contracts: [] };
  }

  if (stack.vm === "evm") {
    const market = commerceModeEvmAddress(
      "fixedPrice",
      args.chainId,
      args.registry,
    );
    const wagmi = evmWagmiChain(args.chainId, args.registry);
    const wc = wagmiWriteUnionId(wagmi);
    if (market == null || wc == null) {
      return { ok: true, vm: null, contracts: [] };
    }
    let tid: bigint;
    try {
      tid = BigInt(args.tokenId);
    } catch (err) {
      return {
        ok: false,
        cause: "invalid_token_id",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      ok: true,
      vm: "evm",
      contracts: [
        {
          key: LISTING_QUOTE_KEY,
          address: market,
          abi: FixedPriceConsignmentAbi,
          functionName: "quoteBuy",
          args: [tid],
          chainId: wc,
        },
        {
          key: LISTING_QUOTE_ASSET_KEY,
          address: market,
          abi: FixedPriceConsignmentAbi,
          functionName: "consignmentAssetOf",
          args: [tid],
          chainId: wc,
        },
      ],
    };
  }

  const mode = resolveCommerceMode("fixedPrice", args.chainId, args.registry);
  if (mode.status !== "configured") {
    return { ok: true, vm: null, contracts: [] };
  }
  return { ok: true, vm: "svm", contracts: [] };
}

/**
 * On-screen checkout amount. SVM uses the listed lot price (same batch as
 * asking). EVM uses quoteBuy, which can differ from stored price on fiat lots.
 */
export function listingCheckoutAmount(args: {
  chainId: number;
  listingPrice: string;
  evmQuote: bigint | undefined;
  registry?: CommercialRegistry;
}): bigint | undefined {
  const stack = commercialActive(args.chainId, args.registry);
  if (stack?.vm === "svm") {
    try {
      const price = BigInt(args.listingPrice);
      return price > 0n ? price : undefined;
    } catch {
      return undefined;
    }
  }
  return args.evmQuote;
}

export function resolveListingSaleQuote(args: {
  plan: ListingSaleQuotePlan | null;
  planning: boolean;
  entry: (key: string) => KeyedEntry | undefined;
  isPending: boolean;
}): ListingSaleQuoteResolved {
  if (args.planning || args.plan == null || !args.plan.ok || args.plan.vm == null) {
    return {
      quote: undefined,
      asset: undefined,
      quotePending: args.planning || args.isPending,
      quoteUnavailable: false,
    };
  }

  if (args.plan.vm === "evm") {
    const quoteEntry = args.entry(LISTING_QUOTE_KEY);
    const assetEntry = args.entry(LISTING_QUOTE_ASSET_KEY);
    const quote =
      quoteEntry?.status === "success" && quoteEntry.result != null
        ? (quoteEntry.result as bigint)
        : undefined;
    const asset =
      assetEntry?.status === "success" && typeof assetEntry.result === "string"
        ? assetEntry.result
        : undefined;
    const quotePending = quoteEntry?.status === "pending" || args.isPending;
    const quoteUnavailable =
      quoteEntry?.status === "refused" ||
      (!quotePending && quote == null);
    return { quote, asset, quotePending, quoteUnavailable };
  }

  return {
    quote: undefined,
    asset: undefined,
    quotePending: false,
    quoteUnavailable: false,
  };
}
