/**
 * React port wiring for {@link executeFixedPriceBuy}.
 * No VM fork — the lib owner decides.
 */

"use client";

import { useActiveAccount } from "@/hooks/use-active-account";
import {
  diagnoseFixedPriceBuyStop,
  executeFixedPriceBuy,
} from "@/lib/commerce/fixed-price-buy";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import { createSvmSignAndSendPort } from "@/lib/web3/svm-sign-and-send-port";
import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";
import type { SvmWriteOwnerRefusal } from "@/lib/web3/svm-write-owner-refusal";
import type { WriteSubmission } from "@/lib/web3/write-outcome";

export function useFixedPriceBuy(): {
  fixedPriceBuy: (args: {
    chainId: number;
    tokenId: string;
    shownPrice: bigint;
    shownSeller: string;
    shownAsset: string;
    evmValue?: bigint;
  }) => Promise<WriteSubmission>;
  nameBuyStop: (args: {
    chainId: number;
    tokenId: string;
    shownPrice: bigint;
    shownSeller: string;
    shownAsset: string;
  }) => Promise<SvmWriteOwnerRefusal | null>;
  isPending: boolean;
  reset: () => void;
} {
  const { account, svmWallet } = useActiveAccount();
  const { writeContractAsync, isPending, reset } = useEvmWriteContract();

  return {
    fixedPriceBuy: ({
      chainId,
      tokenId,
      shownPrice,
      shownSeller,
      shownAsset,
      evmValue,
    }) => {
      let svmPort: SvmSignAndSendPort | undefined;
      if (svmWallet != null) {
        const bound = createSvmSignAndSendPort(svmWallet);
        if (bound.ok) svmPort = bound.port;
      }
      return executeFixedPriceBuy({
        account,
        chainId,
        tokenId,
        shownPrice,
        shownSeller,
        shownAsset,
        evmValue,
        writeEvmContract: (call) => writeContractAsync(call),
        svmPort,
      });
    },
    nameBuyStop: (args) => diagnoseFixedPriceBuyStop(args),
    isPending,
    reset,
  };
}
