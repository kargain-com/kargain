"use client";

/**
 * Sole React owner for storage-deposit EVM/SVM ports (ADR 0017 Decision 5).
 * Wizards pass the result into the upload doors — no VM fork for deposit wiring.
 */

import type { Wallet } from "@wallet-standard/base";
import { useConfig, useSignMessage } from "wagmi";

import { useActiveAccount } from "@/hooks/use-active-account";
import {
  createEvmStorageDepositPorts,
  createSvmStorageDepositPorts,
  storageDepositDisclosureCopy,
} from "@/lib/storage/storage-deposit-ports";
import type { StorageDepositPorts } from "@/lib/storage/storage-deposit";
import type { EvmRawSignMessage } from "@/lib/storage/data-item-signers";
import { commercialNamespaceOf } from "@/lib/web3/active-account";
import { commercialActive } from "@/lib/web3/commercial-active";
import { useEvmSendTransaction } from "@/lib/web3/evm-write-adapter";

export type StorageDepositPortsWithSigner = StorageDepositPorts & {
  /** Raw `personal_sign` for ANS-104 EVM data items (viem `signMessage` shape). */
  evmSignMessage: EvmRawSignMessage;
};

/**
 * Deposit ports from wagmi send + session switchChain; SVM ports from the
 * connected wallet. Optional `svmWallet` overrides the active-account wallet
 * (callers that already hold it).
 *
 * `approveDeposit` shows the disclosure (amount, recipient, who holds the
 * credit, non-refundable) before any wallet prompt; declining sends nothing.
 */
export function useStorageDepositPorts(
  svmWallet?: Wallet | null,
): StorageDepositPortsWithSigner {
  const { sendTransactionAsync } = useEvmSendTransaction();
  const config = useConfig();
  const { signMessageAsync } = useSignMessage();
  const { switchChain, svmWallet: sessionSvmWallet, account } =
    useActiveAccount();
  const wallet = svmWallet !== undefined ? svmWallet : sessionSvmWallet;

  const ns = commercialNamespaceOf(account);
  const stack = ns.ok ? commercialActive(Number(ns.namespace)) : null;

  const ports: StorageDepositPortsWithSigner = {
    evm: createEvmStorageDepositPorts({
      getClient: (chainId) => config.getClient({ chainId }),
      sendNative: ({ chainId, to, value }) =>
        sendTransactionAsync({ to, value, chainId }),
      switchChain: (chainId) => switchChain(chainId),
    }),
    approveDeposit: async (disclosure) => {
      if (stack == null || typeof window === "undefined") return false;
      return window.confirm(storageDepositDisclosureCopy(disclosure, stack));
    },
    evmSignMessage: ({ message }) =>
      signMessageAsync({ message: { raw: message.raw } }),
  };

  if (stack?.vm === "svm" && wallet != null) {
    const svm = createSvmStorageDepositPorts({ stack, wallet });
    if (svm != null) ports.svm = svm;
  }

  return ports;
}
