/**
 * Sole dual-VM owner for FixedPrice owner-withdraw (delist).
 *
 * Panels call through {@link executeFixedPriceOwnerWithdraw}. VM fork lives
 * here only. EVM stays `ownerWithdraw(uint256)`. SVM encodes `OwnerWithdraw`.
 * Answer rent returns to the recorded funder, never assumed to be the seller.
 */

import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { commerceModeEvmAddress, resolveCommerceMode } from "@/lib/commerce/mode";
import {
  readFixedPriceSvmLotSnapshot,
  svmLotWithdrawRefuseReason,
  type FetchSvmAccountDataFn,
  type FixedPriceSvmDerivePda,
} from "@/lib/commerce/fixed-price-svm-lot";
import { encodeSvmInstruction } from "@/lib/svm/encode-instruction";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { mplCoreProgramId, systemProgramId } from "@/lib/svm/foreign-programs";
import type { ActiveAccount, WalletFamilyWanted } from "@/lib/web3/active-account";
import { commercialActive, type CommercialRegistry } from "@/lib/web3/commercial-active";
import { protocolAddressesEqual } from "@/lib/web3/protocol-address";
import type { KargainWriteUnionChainId } from "@/lib/web3/supported-chains";
import { wagmiChainOfStack } from "@/lib/web3/supported-chains";
import {
  AccountRole,
  sendSvmInstruction,
  type SvmSignAndSendPort,
  type SvmWriteAccountMeta,
} from "@/lib/web3/svm-write-adapter";
import {
  SvmWriteOwnerRefusal,
  throwSvmWriteSendRefusal,
} from "@/lib/web3/svm-write-owner-refusal";
import {
  txWriteAvailabilityForCapability,
  txWriteRefusalMessage,
} from "@/lib/web3/tx-write-availability";
import type { WriteSubmission } from "@/lib/web3/write-outcome";

export type FixedPriceOwnerWithdrawEvmCall = {
  address: `0x${string}`;
  abi: typeof FixedPriceConsignmentAbi;
  functionName: "ownerWithdraw";
  args: [bigint];
  chainId: number;
};

export type FixedPriceOwnerWithdrawSvmPlan = {
  programId: string;
  data: Uint8Array;
  accounts: readonly SvmWriteAccountMeta[];
  feePayer: string;
};

export type FixedPriceOwnerWithdrawCause =
  | "disconnected"
  | "wrong_vm"
  | "unresolved_namespace"
  | "not_in_program"
  | "product_owner_owed"
  | "authority_only"
  | "mode_not_configured"
  | "invalid_token_id"
  | "lot_closed"
  | "agent_lot_not_supported"
  | "seller_changed"
  | "not_seller"
  | "lot_unavailable"
  | "lot_decode_failed"
  | "config_unavailable"
  | "config_decode_failed"
  | "encumbrance_seed_required"
  | "answers_unavailable"
  | "answers_decode_failed"
  | "funder_mismatch"
  | "encode_failed"
  | "pda_failed"
  | "wallet_cannot_sign_and_send"
  | "no_connected_account"
  | "send_failed";

export type PlanFixedPriceOwnerWithdrawResult =
  | { ok: true; vm: "evm"; call: FixedPriceOwnerWithdrawEvmCall }
  | { ok: true; vm: "svm"; plan: FixedPriceOwnerWithdrawSvmPlan }
  | {
      ok: false;
      cause: FixedPriceOwnerWithdrawCause;
      detail: string;
      wanted?: WalletFamilyWanted;
    };

export type WriteEvmOwnerWithdrawFn = (
  args: FixedPriceOwnerWithdrawEvmCall,
) => Promise<`0x${string}`>;

export function buildEvmFixedPriceOwnerWithdrawCall(args: {
  address: `0x${string}`;
  tokenId: string;
  chainId: KargainWriteUnionChainId;
}): FixedPriceOwnerWithdrawEvmCall {
  return {
    address: args.address,
    abi: FixedPriceConsignmentAbi,
    functionName: "ownerWithdraw",
    args: [BigInt(args.tokenId)],
    chainId: args.chainId,
  };
}

/** OwnerWithdraw metas — processor / ADR 0026 §g order. */
export function assembleFixedPriceOwnerWithdrawAccounts(args: {
  seller: string;
  consignment: string;
  recall: string;
  binding: string;
  passportConfig: string;
  asset: string;
  custody: string;
  recipient: string;
  payer: string;
  core: string;
  system: string;
  answerLeave: string;
  answerOpen: string;
  answerFunder: string;
}): SvmWriteAccountMeta[] {
  return [
    { address: args.seller, role: AccountRole.READONLY_SIGNER },
    { address: args.consignment, role: AccountRole.WRITABLE },
    { address: args.recall, role: AccountRole.WRITABLE },
    { address: args.binding, role: AccountRole.READONLY },
    { address: args.passportConfig, role: AccountRole.READONLY },
    { address: args.asset, role: AccountRole.WRITABLE },
    { address: args.custody, role: AccountRole.READONLY },
    { address: args.recipient, role: AccountRole.WRITABLE },
    { address: args.payer, role: AccountRole.WRITABLE_SIGNER },
    { address: args.core, role: AccountRole.READONLY },
    { address: args.system, role: AccountRole.READONLY },
    { address: args.answerLeave, role: AccountRole.WRITABLE },
    { address: args.answerOpen, role: AccountRole.WRITABLE },
    { address: args.answerFunder, role: AccountRole.WRITABLE },
  ];
}

export async function planFixedPriceOwnerWithdraw(input: {
  account: ActiveAccount;
  chainId: number;
  tokenId: string;
  shownSeller: string;
  registry?: CommercialRegistry;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
}): Promise<PlanFixedPriceOwnerWithdrawResult> {
  const avail = txWriteAvailabilityForCapability(
    input.account,
    "fixed_price_owner_withdraw",
    input.chainId,
    input.registry,
  );
  if (!avail.available) {
    return {
      ok: false,
      cause: avail.cause,
      detail: txWriteRefusalMessage(avail),
      ...(avail.cause === "wrong_vm" ? { wanted: avail.wanted } : {}),
    };
  }

  const stack = commercialActive(input.chainId, input.registry);
  if (stack == null) {
    return {
      ok: false,
      cause: "unresolved_namespace",
      detail: "commercial stack missing after availability admit",
    };
  }

  const mode = resolveCommerceMode("fixedPrice", input.chainId, input.registry);
  if (mode.status !== "configured") {
    return { ok: false, cause: "mode_not_configured", detail: mode.cause };
  }

  if (avail.vm === "evm") {
    if (stack.vm !== "evm") {
      return { ok: false, cause: "wrong_vm", detail: "availability/stack vm mismatch", wanted: stack.vm };
    }
    const address = commerceModeEvmAddress(
      "fixedPrice",
      input.chainId,
      input.registry,
    );
    if (address == null) {
      return {
        ok: false,
        cause: "mode_not_configured",
        detail: `no FixedPrice hex for chain ${input.chainId}`,
      };
    }
    try {
      return {
        ok: true,
        vm: "evm",
        call: buildEvmFixedPriceOwnerWithdrawCall({
          address,
          tokenId: input.tokenId,
          chainId: wagmiChainOfStack(stack),
        }),
      };
    } catch (err) {
      return {
        ok: false,
        cause: "invalid_token_id",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (stack.vm !== "svm" || input.account.status !== "connected" || input.account.vm !== "svm") {
    return { ok: false, cause: "wrong_vm", detail: "SVM plan requires connected SVM session", wanted: "svm" };
  }

  const snapshotResult = await readFixedPriceSvmLotSnapshot({
    stack,
    modeProgramId: mode.address,
    tokenId: input.tokenId,
    fetchAccountData: input.fetchAccountData,
    derivePda: input.derivePda,
  });
  if (!snapshotResult.ok) {
    return { ok: false, cause: snapshotResult.cause, detail: snapshotResult.detail };
  }
  const snapshot = snapshotResult.snapshot;
  const refuse = svmLotWithdrawRefuseReason(snapshot.lot);
  if (refuse != null) {
    return { ok: false, cause: refuse, detail: refuse };
  }
  const namespace = Number(stack.namespace);
  if (!protocolAddressesEqual(namespace, snapshot.lot.seller, input.shownSeller)) {
    return { ok: false, cause: "seller_changed", detail: "seller changed" };
  }
  if (!protocolAddressesEqual(namespace, snapshot.lot.seller, input.account.address)) {
    return { ok: false, cause: "not_seller", detail: "session is not the lot seller" };
  }

  let tokenBytes: Uint8Array;
  try {
    tokenBytes = tokenIdToBytes32(input.tokenId);
  } catch (err) {
    return {
      ok: false,
      cause: "invalid_token_id",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const encoded = encodeSvmInstruction({
    program: "kar-fixed-price",
    variant: "OwnerWithdraw",
    fields: { token_id: tokenBytes },
  });
  if (!encoded.ok) {
    return { ok: false, cause: "encode_failed", detail: `${encoded.cause}:${encoded.detail}` };
  }

  const seller = input.account.address;
  const accounts = assembleFixedPriceOwnerWithdrawAccounts({
    seller,
    consignment: snapshot.consignment,
    recall: snapshot.recall,
    binding: snapshot.binding,
    passportConfig: snapshot.passportConfig,
    asset: snapshot.assetPda,
    custody: snapshot.custody,
    recipient: snapshot.lot.seller,
    payer: seller,
    core: mplCoreProgramId(),
    system: systemProgramId(),
    answerLeave: snapshot.answerLeave,
    answerOpen: snapshot.answerOpen,
    answerFunder: snapshot.answerFunder,
  });

  return {
    ok: true,
    vm: "svm",
    plan: {
      programId: mode.address,
      data: encoded.data,
      accounts,
      feePayer: seller,
    },
  };
}

export async function executeFixedPriceOwnerWithdraw(input: {
  account: ActiveAccount;
  chainId: number;
  tokenId: string;
  shownSeller: string;
  writeEvmContract: WriteEvmOwnerWithdrawFn;
  registry?: CommercialRegistry;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
  svmPort?: SvmSignAndSendPort;
  fetchBlockhash?: Parameters<typeof sendSvmInstruction>[0]["fetchBlockhash"];
}): Promise<WriteSubmission> {
  const planned = await planFixedPriceOwnerWithdraw(input);
  if (!planned.ok) {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceOwnerWithdraw",
      cause: planned.cause,
      detail: planned.detail,
      wanted: planned.wanted,
    });
  }
  if (planned.vm === "evm") {
    return input.writeEvmContract(planned.call);
  }
  if (input.svmPort == null) {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceOwnerWithdraw",
      cause: "no_connected_account",
    });
  }
  const stack = commercialActive(input.chainId, input.registry);
  if (stack == null || stack.vm !== "svm") {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceOwnerWithdraw",
      cause: "unresolved_namespace",
    });
  }
  const sent = await sendSvmInstruction({
    stack,
    programId: planned.plan.programId,
    data: planned.plan.data,
    accounts: planned.plan.accounts,
    feePayer: planned.plan.feePayer,
    port: input.svmPort,
    fetchBlockhash: input.fetchBlockhash,
  });
  if (!sent.ok) {
    throwSvmWriteSendRefusal("fixedPriceOwnerWithdraw", sent);
  }
  return sent.submission;
}
