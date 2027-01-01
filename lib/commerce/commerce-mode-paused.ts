/**
 * Dual-VM commerce mode pause. EVM: paused(). SVM: CommerceConfig.paused
 * (fixed-price) or AscendingConfig.paused from the mode config account.
 */

import {
  commerceModeAbi,
  commerceModeEvmAddress,
  resolveCommerceMode,
  type CommerceMode,
} from "@/lib/commerce/mode";
import {
  decodeAscendingConfig,
  decodeCommerceConfig,
} from "@/lib/svm/decode-account-state";
import { deriveSvmPda } from "@/lib/svm/derive-pda";
import { commercialActive, type CommercialRegistry } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import type { KeyedContract, KeyedEntry } from "@/lib/web3/keyed-multicall";
import { isSvmAccountData } from "@/lib/web3/svm-rpc";

export const COMMERCE_MODE_PAUSED_KEY = "paused" as const;
export const COMMERCE_MODE_PAUSED_SVM_CONFIG_KEY = "svm.mode.config" as const;

export type CommerceModePausedPlan =
  | { ok: true; vm: "evm" | "svm"; mode: CommerceMode; contracts: readonly KeyedContract[] }
  | { ok: true; vm: null; mode: CommerceMode; contracts: readonly [] }
  | { ok: false; cause: "pda_failed"; detail: string };

export async function planCommerceModePausedReads(args: {
  mode: CommerceMode;
  chainId: number;
  registry?: CommercialRegistry;
}): Promise<CommerceModePausedPlan> {
  const stack = commercialActive(args.chainId, args.registry);
  if (stack == null) {
    return { ok: true, vm: null, mode: args.mode, contracts: [] };
  }

  if (stack.vm === "evm") {
    const address = commerceModeEvmAddress(args.mode, args.chainId, args.registry);
    const wagmi = evmWagmiChain(args.chainId, args.registry);
    const wc = wagmiWriteUnionId(wagmi);
    if (address == null || wc == null) {
      return { ok: true, vm: null, mode: args.mode, contracts: [] };
    }
    return {
      ok: true,
      vm: "evm",
      mode: args.mode,
      contracts: [
        {
          key: COMMERCE_MODE_PAUSED_KEY,
          address,
          abi: commerceModeAbi(args.mode),
          functionName: "paused",
          chainId: wc,
        },
      ],
    };
  }

  const mode = resolveCommerceMode(args.mode, args.chainId, args.registry);
  if (mode.status !== "configured") {
    return { ok: true, vm: null, mode: args.mode, contracts: [] };
  }
  const pda = await deriveSvmPda({
    recipe: "kargain-consignment-base/config",
    programId: mode.address,
  });
  if (!pda.ok) {
    return { ok: false, cause: "pda_failed", detail: `${pda.cause}:${pda.detail}` };
  }
  return {
    ok: true,
    vm: "svm",
    mode: args.mode,
    contracts: [
      {
        key: COMMERCE_MODE_PAUSED_SVM_CONFIG_KEY,
        vm: "svm",
        account: pda.address,
      },
    ],
  };
}

export function resolveCommerceModePaused(args: {
  plan: CommerceModePausedPlan | null;
  planning: boolean;
  entry: (key: string) => KeyedEntry | undefined;
}): { paused: boolean | undefined; isPending: boolean } {
  if (args.planning || args.plan == null || !args.plan.ok || args.plan.vm == null) {
    return { paused: undefined, isPending: args.planning };
  }
  if (args.plan.vm === "evm") {
    const entry = args.entry(COMMERCE_MODE_PAUSED_KEY);
    if (entry == null || entry.status === "pending") {
      return { paused: undefined, isPending: true };
    }
    if (entry.status !== "success") {
      return { paused: undefined, isPending: false };
    }
    return { paused: entry.result === true, isPending: false };
  }
  const entry = args.entry(COMMERCE_MODE_PAUSED_SVM_CONFIG_KEY);
  if (entry == null || entry.status === "pending") {
    return { paused: undefined, isPending: true };
  }
  if (entry.status !== "success" || !isSvmAccountData(entry.result)) {
    return { paused: undefined, isPending: false };
  }
  if (args.plan.mode === "ascending") {
    const decoded = decodeAscendingConfig(entry.result.data);
    if (!decoded.ok) return { paused: undefined, isPending: false };
    return { paused: decoded.value.paused, isPending: false };
  }
  const decoded = decodeCommerceConfig(entry.result.data);
  if (!decoded.ok) return { paused: undefined, isPending: false };
  return { paused: decoded.value.paused, isPending: false };
}
