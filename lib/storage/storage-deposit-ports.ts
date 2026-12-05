/**
 * Chain-facing ports for the storage-deposit owner (ADR 0017 Decision 5).
 * Pure factories over injected clients and wallet handles — the React hook
 * only supplies wagmi's send / switch and the wallet; the EVM and SVM chain
 * reads live here, beside the owner that consumes them.
 */

import { isAddressEqual, type Client } from "viem";
import {
  getBlock,
  getBlockNumber,
  getTransaction,
  getTransactionCount,
  getTransactionReceipt,
} from "viem/actions";

import type {
  EvmDepositConfirm,
  EvmDepositIntentSearch,
  StorageDepositDisclosure,
  StorageDepositEvmPorts,
  StorageDepositSvmPorts,
} from "@/lib/storage/storage-deposit";
import { storageServiceRow } from "@/lib/storage/storage-service-rows";
import type {
  CommercialActiveStack,
  CommercialNativeUnit,
  Eip155ChainId,
  SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";
import {
  fetchProductSvmFinalizedBlockHeight,
  fetchProductSvmLatestBlockhash,
  findProductSvmDepositSignature,
  createProductSvmFundingTxConfirmPort,
} from "@/lib/web3/svm-rpc";
import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";
import { shortAddress } from "@/lib/web3/wallet-display";

// ---------------------------------------------------------------- EVM

/** Blocks scanned back from the tip when locating a payer's nonce. */
const EVM_NONCE_SEARCH_WINDOW = 50_000n;
/** Nonces inspected per search. */
const EVM_NONCE_SEARCH_MAX = 8;

type NonceBlock = { block: bigint };

/** Smallest block in the window whose payer nonce count exceeds `nonce`. */
async function blockOfNonce(
  client: Client,
  payer: `0x${string}`,
  nonce: number,
  tip: bigint,
): Promise<NonceBlock> {
  let lo = tip > EVM_NONCE_SEARCH_WINDOW ? tip - EVM_NONCE_SEARCH_WINDOW : 0n;
  let hi = tip;
  const atLo = await getTransactionCount(client, {
    address: payer,
    blockNumber: lo,
  });
  if (atLo > nonce) throw new Error("nonce older than the search window");
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const count = await getTransactionCount(client, {
      address: payer,
      blockNumber: mid,
    });
    if (count <= nonce) lo = mid + 1n;
    else hi = mid;
  }
  return { block: lo };
}

async function txAtNonce(
  client: Client,
  payer: `0x${string}`,
  nonce: number,
  tip: bigint,
): Promise<{
  hash: `0x${string}`;
  to: `0x${string}` | null;
  value: bigint;
  block: bigint;
} | null> {
  const { block } = await blockOfNonce(client, payer, nonce, tip);
  const found = await getBlock(client, {
    blockNumber: block,
    includeTransactions: true,
  });
  for (const tx of found.transactions) {
    if (
      typeof tx === "object" &&
      tx.nonce === nonce &&
      isAddressEqual(tx.from, payer)
    ) {
      return { hash: tx.hash, to: tx.to ?? null, value: tx.value, block };
    }
  }
  return null;
}

function paysTarget(
  tx: { to: `0x${string}` | null; value: bigint },
  to: `0x${string}`,
  minValue: bigint,
): boolean {
  return tx.to != null && isAddressEqual(tx.to, to) && tx.value >= minValue;
}

export function createEvmStorageDepositPorts(args: {
  getClient: (chainId: number) => Client;
  sendNative: StorageDepositEvmPorts["sendNative"];
  switchChain: (chainId: Eip155ChainId) => Promise<void>;
}): StorageDepositEvmPorts {
  // The nonce of every hash this tab saw — needed to recognise a replacement.
  const nonceByHash = new Map<string, number>();

  return {
    switchChain: args.switchChain,
    sendNative: args.sendNative,

    readPendingNonce: ({ chainId, payer }) =>
      getTransactionCount(args.getClient(chainId), {
        address: payer,
        blockTag: "pending",
      }),

    findDepositTx: async ({
      chainId,
      payer,
      fromNonce,
      to,
      value,
      excluded,
    }): Promise<EvmDepositIntentSearch> => {
      const client = args.getClient(chainId);
      try {
        const latest = await getTransactionCount(client, {
          address: payer,
          blockTag: "latest",
        });
        const pending = await getTransactionCount(client, {
          address: payer,
          blockTag: "pending",
        });
        const pendingViewEmpty = pending <= latest;
        if (latest > fromNonce) {
          const tip = await getBlockNumber(client);
          const end = Math.min(latest, fromNonce + EVM_NONCE_SEARCH_MAX);
          for (let nonce = fromNonce; nonce < end; nonce++) {
            const tx = await txAtNonce(client, payer, nonce, tip);
            if (
              tx != null &&
              paysTarget(tx, to, value) &&
              tx.value === value &&
              !excluded.includes(tx.hash)
            ) {
              nonceByHash.set(tx.hash, nonce);
              return { kind: "found", hash: tx.hash };
            }
          }
        }
        return { kind: "none", pendingViewEmpty };
      } catch {
        return { kind: "unavailable" };
      }
    },

    confirm: async ({
      chainId,
      payer,
      txHash,
      to,
      minValue,
    }): Promise<EvmDepositConfirm> => {
      const client = args.getClient(chainId);
      const finalizedBlock = (
        await getBlock(client, { blockTag: "finalized" })
      ).number;

      let receipt: Awaited<ReturnType<typeof getTransactionReceipt>> | null =
        null;
      try {
        receipt = await getTransactionReceipt(client, { hash: txHash });
      } catch {
        receipt = null;
      }

      if (receipt != null) {
        if (receipt.status === "success") {
          return { kind: "landed", hash: txHash };
        }
        // Reverted: a negative decision — only from a finalized block.
        return receipt.blockNumber <= finalizedBlock
          ? { kind: "reverted" }
          : { kind: "pending" };
      }

      let nonce = nonceByHash.get(txHash);
      if (nonce == null) {
        try {
          const tx = await getTransaction(client, { hash: txHash });
          nonce = tx.nonce;
          nonceByHash.set(txHash, tx.nonce);
        } catch {
          return { kind: "pending" };
        }
      }

      const latest = await getTransactionCount(client, {
        address: payer,
        blockTag: "latest",
      });
      if (latest <= nonce) return { kind: "pending" };

      // The payer's nonce moved on without this hash: something replaced it.
      const tip = await getBlockNumber(client);
      const replacement = await txAtNonce(client, payer, nonce, tip);
      if (replacement == null || replacement.block > finalizedBlock) {
        return { kind: "pending" };
      }
      if (paysTarget(replacement, to, minValue)) {
        nonceByHash.set(replacement.hash, nonce);
        return { kind: "replaced", hash: replacement.hash };
      }
      return { kind: "cancelled" };
    },
  };
}

// ---------------------------------------------------------------- SVM

/**
 * SVM deposit ports from a bound sign-and-send port (Wallet Standard access
 * stays in the SVM owner that built the port).
 */
export function createSvmStorageDepositPorts(args: {
  stack: SvmCommercialActiveStack;
  signAndSend: SvmSignAndSendPort;
}): StorageDepositSvmPorts {
  return {
    signAndSend: args.signAndSend,
    fetchBlockhash: () => fetchProductSvmLatestBlockhash(),
    confirmFinalized: createProductSvmFundingTxConfirmPort(args.stack),
    readFinalizedBlockHeight: fetchProductSvmFinalizedBlockHeight,
    findDepositSignature: findProductSvmDepositSignature,
  };
}

/**
 * Bind SVM deposit ports when the commercial stack is SVM and a sign-and-send
 * port is present. The `stack.vm` fork lives here (hooks stay blind).
 */
export function tryCreateSvmStorageDepositPorts(args: {
  stack: CommercialActiveStack | null;
  signAndSend: SvmSignAndSendPort | null | undefined;
}): StorageDepositSvmPorts | null {
  if (args.stack == null || args.signAndSend == null) return null;
  if (args.stack.vm !== "svm") return null;
  return createSvmStorageDepositPorts({
    stack: args.stack,
    signAndSend: args.signAndSend,
  });
}

// ---------------------------------------------------------------- disclosure

/** Structured disclosure fields; the dialog renders these and nothing else. */
export type StorageDepositDisclosureView = {
  title: string;
  /** Native-token amount with unit label (`font-mono tabular-nums` in the UI). */
  amount: string;
  recipientLabel: string;
  recipientAddress: string;
  recipientShort: string;
  holderLabel: string;
  payerAddress: string;
  payerShort: string;
  holderNote: string;
  refundNote: string;
  leftoverNote: string;
};

/**
 * What the user reads before the deposit prompt (ADR 0017 Decision 10):
 * amount in the native token, the recipient, who holds the credit, and that
 * Turbo credits are not refundable. Sole sentence owner for the disclosure
 * dialog.
 */
export function storageDepositDisclosureView(
  disclosure: StorageDepositDisclosure,
  stack: CommercialActiveStack,
): StorageDepositDisclosureView {
  const unit: CommercialNativeUnit = stack.nativeUnit;
  const holder = storageServiceRow(disclosure.serviceId).creditHolderName;
  return {
    title: "Deposit for permanent storage",
    amount: formatNativeAmountLabeled(disclosure.amountBaseUnits, unit),
    recipientLabel: `${holder} storage service`,
    recipientAddress: disclosure.recipient,
    recipientShort: shortAddress(disclosure.recipient),
    holderLabel: `Credit held by ${holder} under your address`,
    payerAddress: disclosure.payer,
    payerShort: shortAddress(disclosure.payer),
    holderNote: `${holder} holds the credit under your own address, not under Kargain.`,
    refundNote: `${holder} credits are not refundable.`,
    leftoverNote: "Anything left over stays as your storage credit.",
  };
}
