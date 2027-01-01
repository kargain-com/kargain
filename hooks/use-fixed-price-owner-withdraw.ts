/**
 * React port wiring for {@link executeFixedPriceOwnerWithdraw}.
 * No VM fork — the lib owner decides.
 */

"use client";

import { useActiveAccount } from "@/hooks/use-active-account";
import { executeFixedPriceOwnerWithdraw } from "@/lib/commerce/fixed-price-owner-withdraw";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import { createSvmSignAndSendPort } from "@/lib/web3/svm-sign-and-send-port";
import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";
import type { WriteSubmission } from "@/lib/web3/write-outcome";

export function useFixedPriceOwnerWithdraw(): {
  fixedPriceOwnerWithdraw: (args: {
    chainId: number;
    tokenId: string;
    shownSeller: string;
  }) => Promise<WriteSubmission>;
  isPending: boolean;
  reset: () => void;
} {
  const { account, svmWallet } = useActiveAccount();
  const { writeContractAsync, isPending, reset } = useEvmWriteContract();

  return {
    fixedPriceOwnerWithdraw: ({ chainId, tokenId, shownSeller }) => {
      let svmPort: SvmSignAndSendPort | undefined;
      if (svmWallet != null) {
        const bound = createSvmSignAndSendPort(svmWallet);
        if (bound.ok) svmPort = bound.port;
      }
      return executeFixedPriceOwnerWithdraw({
        account,
        chainId,
        tokenId,
        shownSeller,
        writeEvmContract: (call) => writeContractAsync(call),
        svmPort,
      });
    },
    isPending,
    reset,
  };
}
