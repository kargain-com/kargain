/**
 * Dual-VM fixed-price sale quote. EVM: quoteBuy + consignmentAssetOf.
 * SVM: lot price and settlement asset from the consignment account.
 * Native SOL quote equals the lot price.
 */

import { commerceModeEvmAddress, resolveCommerceMode } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { decodeConsignmentRecord } from "@/lib/svm/decode-account-state";
import { deriveSvmPda } from "@/lib/svm/derive-pda";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { commercialActive, type CommercialRegistry } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import type { KeyedContract, KeyedEntry } from "@/lib/web3/keyed-multicall";
import { isSvmAccountData } from "@/lib/web3/svm-rpc";

export const LISTING_QUOTE_KEY = "quoteBuy" as const;
export const LISTING_QUOTE_ASSET_KEY = "consignmentAssetOf" as const;
export const LISTING_QUOTE_SVM_LOT_KEY = "svm.quote.lot" as const;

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
  let tokenBytes: Uint8Array;
  try {
    tokenBytes = tokenIdToBytes32(args.tokenId);
  } catch (err) {
    return {
      ok: false,
      cause: "invalid_token_id",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const pda = await deriveSvmPda({
    recipe: "kargain-consignment-base/consignment",
    programId: mode.address,
    seeds: { token_id: tokenBytes },
  });
  if (!pda.ok) {
    return { ok: false, cause: "pda_failed", detail: `${pda.cause}:${pda.detail}` };
  }
  return {
    ok: true,
    vm: "svm",
    contracts: [{ key: LISTING_QUOTE_SVM_LOT_KEY, vm: "svm", account: pda.address }],
  };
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

  const lotEntry = args.entry(LISTING_QUOTE_SVM_LOT_KEY);
  if (lotEntry == null || lotEntry.status === "pending" || args.isPending) {
    return {
      quote: undefined,
      asset: undefined,
      quotePending: true,
      quoteUnavailable: false,
    };
  }
  if (lotEntry.status === "refused" || !isSvmAccountData(lotEntry.result)) {
    return {
      quote: undefined,
      asset: undefined,
      quotePending: false,
      quoteUnavailable: true,
    };
  }
  const decoded = decodeConsignmentRecord(lotEntry.result.data);
  if (!decoded.ok || decoded.value.price <= 0n) {
    return {
      quote: undefined,
      asset: undefined,
      quotePending: false,
      quoteUnavailable: true,
    };
  }
  return {
    quote: decoded.value.price,
    asset: decoded.value.asset,
    quotePending: false,
    quoteUnavailable: false,
  };
}
