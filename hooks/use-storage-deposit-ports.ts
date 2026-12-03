"use client";

/**
 * Sole React owner for storage-deposit EVM/SVM ports (ADR 0017 Decision 5).
 * Wizards pass the result into the upload doors — no VM fork for deposit wiring.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { Wallet } from "@wallet-standard/base";
import { useConfig, useSignMessage } from "wagmi";

import { useActiveAccount } from "@/hooks/use-active-account";
import {
  createEvmStorageDepositPorts,
  tryCreateSvmStorageDepositPorts,
} from "@/lib/storage/storage-deposit-ports";
import type {
  StorageDepositDisclosure,
  StorageDepositPorts,
} from "@/lib/storage/storage-deposit";
import type { EvmRawSignMessage } from "@/lib/storage/data-item-signers";
import { commercialNamespaceOf } from "@/lib/web3/active-account";
import {
  commercialActive,
  type CommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { useEvmSendTransaction } from "@/lib/web3/evm-write-adapter";
import { createSvmSignAndSendPort } from "@/lib/web3/svm-sign-and-send-port";

export type StorageDepositPortsWithSigner = StorageDepositPorts & {
  /** Raw `personal_sign` for ANS-104 EVM data items (viem `signMessage` shape). */
  evmSignMessage: EvmRawSignMessage;
};

/**
 * Props for `StorageDepositDisclosureDialog`. Every caller of this hook mounts
 * the dialog: `<StorageDepositDisclosureDialog {...disclosure} />`.
 */
export type StorageDepositDisclosureState = {
  open: boolean;
  disclosure: StorageDepositDisclosure | null;
  stack: CommercialActiveStack | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
};

type PendingDisclosure = {
  disclosure: StorageDepositDisclosure;
  stack: CommercialActiveStack;
  resolve: (approved: boolean) => void;
};

/**
 * Deposit ports from wagmi send + session switchChain; SVM ports from the
 * connected wallet. Optional `svmWallet` overrides the active-account wallet
 * (callers that already hold it).
 *
 * `approveDeposit` opens the in-app disclosure (amount, recipient, who holds
 * the credit, non-refundable) before any wallet prompt and resolves with the
 * user's answer; declining or dismissing sends nothing.
 */
export function useStorageDepositPorts(svmWallet?: Wallet | null): {
  ports: StorageDepositPortsWithSigner;
  disclosure: StorageDepositDisclosureState;
} {
  const { sendTransactionAsync } = useEvmSendTransaction();
  const config = useConfig();
  const { signMessageAsync } = useSignMessage();
  const { switchChain, svmWallet: sessionSvmWallet, account } =
    useActiveAccount();
  const wallet = svmWallet !== undefined ? svmWallet : sessionSvmWallet;

  const ns = commercialNamespaceOf(account);
  const stack: CommercialActiveStack | null = ns.ok
    ? (commercialActive(Number(ns.namespace)) ?? null)
    : null;

  const [pending, setPending] = useState<PendingDisclosure | null>(null);
  const pendingRef = useRef<PendingDisclosure | null>(null);

  const settle = useCallback((approved: boolean) => {
    const current = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    current?.resolve(approved);
  }, []);

  // An unmounted caller can no longer answer: decline so nothing is sent.
  useEffect(() => () => settle(false), [settle]);

  const ports: StorageDepositPortsWithSigner = {
    evm: createEvmStorageDepositPorts({
      getClient: (chainId) => config.getClient({ chainId }),
      sendNative: ({ chainId, to, value }) =>
        sendTransactionAsync({ to, value, chainId }),
      switchChain: (chainId) => switchChain(chainId),
    }),
    approveDeposit: (disclosure) => {
      if (stack == null) return Promise.resolve(false);
      settle(false);
      return new Promise<boolean>((resolve) => {
        const next: PendingDisclosure = { disclosure, stack, resolve };
        pendingRef.current = next;
        setPending(next);
      });
    },
    evmSignMessage: ({ message }) =>
      signMessageAsync({ message: { raw: message.raw } }),
  };

  const bound =
    wallet != null ? createSvmSignAndSendPort(wallet) : null;
  const svm = tryCreateSvmStorageDepositPorts({
    stack,
    signAndSend: bound?.ok === true ? bound.port : null,
  });
  if (svm != null) ports.svm = svm;

  return {
    ports,
    disclosure: {
      open: pending != null,
      disclosure: pending?.disclosure ?? null,
      stack: pending?.stack ?? null,
      onOpenChange: (open) => {
        if (!open) settle(false);
      },
      onConfirm: () => settle(true),
      onCancel: () => settle(false),
    },
  };
}
