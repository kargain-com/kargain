/**
 * Sole dual-VM owner for FixedPrice buy.
 *
 * Panels call through {@link executeFixedPriceBuy} (via `useFixedPriceBuy`)
 * and pass the result through `runTx`. VM fork lives here only.
 * EVM stays `buy(uint256)` until the next contract set (SPEC D-46).
 * SVM encodes `BuyWithLimit` with the on-screen amount as the spending limit.
 */

import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { commerceModeEvmAddress, resolveCommerceMode } from "@/lib/commerce/mode";
import { sellerShareFromLotFee } from "@/lib/commerce/listing-seller-share";
import {
  isSvmNativeSettlementAsset,
  SVM_NATIVE_SETTLEMENT_ASSET,
} from "@/lib/commerce/listing-settlement-display";
import {
  EMPTY_ACCOUNT_SPACE,
  ESCROW_VAULT_SPACE,
  readFixedPriceSvmLotSnapshot,
  svmAddressBytes32,
  svmLotBuyRefuseReason,
  type FetchSvmAccountDataFn,
  type FixedPriceSvmDerivePda,
  type FixedPriceSvmLotSnapshot,
} from "@/lib/commerce/fixed-price-svm-lot";
import { encodeSvmInstruction } from "@/lib/svm/encode-instruction";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { mplCoreProgramId, systemProgramId } from "@/lib/svm/foreign-programs";
import type { ActiveAccount, WalletFamilyWanted } from "@/lib/web3/active-account";
import {
  commercialActive,
  nativeUnitOf,
  type CommercialRegistry,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";
import { protocolAddressesEqual } from "@/lib/web3/protocol-address";
import type { KargainWriteUnionChainId } from "@/lib/web3/supported-chains";
import { wagmiChainOfStack } from "@/lib/web3/supported-chains";
import {
  fetchProductSvmBalance,
  fetchProductSvmFeeForMessage,
  fetchProductSvmRentExemption,
} from "@/lib/web3/svm-rpc";
import {
  AccountRole,
  compileSvmInstructionMessage,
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
import type { TxRefusal } from "@/lib/web3/tx-refusal";
import type { WriteSubmission } from "@/lib/web3/write-outcome";

const U64_MAX = (1n << 64n) - 1n;

export type FixedPriceBuyEvmCall = {
  address: `0x${string}`;
  abi: typeof FixedPriceConsignmentAbi;
  functionName: "buy";
  args: [bigint];
  chainId: number;
  value?: bigint;
};

export type FixedPriceBuySvmPlan = {
  programId: string;
  data: Uint8Array;
  accounts: readonly SvmWriteAccountMeta[];
  feePayer: string;
};

export type FixedPriceBuyCause =
  | "disconnected"
  | "wrong_vm"
  | "unresolved_namespace"
  | "not_in_program"
  | "product_owner_owed"
  | "authority_only"
  | "mode_not_configured"
  | "invalid_token_id"
  | "invalid_price"
  | "lot_closed"
  | "seller_changed"
  | "became_agented"
  | "asset_changed"
  | "mode_paused"
  | "price_above_shown"
  | "price_raised"
  | "agent_lot_not_supported"
  | "token_lot_not_supported"
  | "usd_price_not_supported"
  | "insufficient_sol"
  | "remainder_below_rent"
  | "payout_below_rent"
  | "lot_unavailable"
  | "lot_decode_failed"
  | "config_unavailable"
  | "config_decode_failed"
  | "encumbrance_seed_required"
  | "answers_unavailable"
  | "answers_decode_failed"
  | "funder_mismatch"
  | "fee_unavailable"
  | "rent_unavailable"
  | "balance_unavailable"
  | "encode_failed"
  | "pda_failed"
  | "wallet_cannot_sign_and_send"
  | "no_connected_account"
  | "send_failed";

export type PlanFixedPriceBuyResult =
  | { ok: true; vm: "evm"; call: FixedPriceBuyEvmCall }
  | { ok: true; vm: "svm"; plan: FixedPriceBuySvmPlan; disclosure: FixedPriceBuyDisclosure }
  | {
      ok: false;
      cause: FixedPriceBuyCause;
      detail: string;
      wanted?: WalletFamilyWanted;
      price?: bigint;
    };

export type FixedPriceBuyDisclosure = {
  price: bigint;
  escrowRent: bigint;
  messageFee: bigint;
  total: bigint;
  priceLabel: string;
  escrowRentLabel: string;
  messageFeeLabel: string;
  totalLabel: string;
  priorityFeeNote: string;
};

export type WriteEvmBuyFn = (args: FixedPriceBuyEvmCall) => Promise<`0x${string}`>;

export type FetchLamportsFn = (
  account: string,
) => Promise<{ ok: true; lamports: bigint } | { ok: false; cause: string; detail: string }>;
export type FetchRentFn = (
  space: number,
) => Promise<{ ok: true; lamports: bigint } | { ok: false; cause: string; detail: string }>;
export type FetchFeeFn = (
  messageBase64: string,
) => Promise<{ ok: true; lamports: bigint } | { ok: false; cause: string; detail: string }>;

export const FIXED_PRICE_BUY_PRIORITY_FEE_NOTE =
  "The wallet may add a priority fee on top of this total.";

const FIXED_PRICE_BUY_PLAN_RETRYABLE_CAUSES = [
  "lot_unavailable",
  "config_unavailable",
  "answers_unavailable",
  "fee_unavailable",
  "rent_unavailable",
  "balance_unavailable",
] as const satisfies readonly FixedPriceBuyCause[];

/** Network did not answer — the plan may run again without a page reload. */
export function isFixedPriceBuyPlanRetryable(
  cause: FixedPriceBuyCause,
): boolean {
  return (FIXED_PRICE_BUY_PLAN_RETRYABLE_CAUSES as readonly string[]).includes(
    cause,
  );
}

/**
 * Lot-derived stop causes are only for an outcome known to have failed.
 * Unknown status is not a stop.
 */
export function fixedPriceBuyStopNamesLotCause(
  kind: TxRefusal["kind"],
): boolean {
  return (
    kind === "write_refused" ||
    kind === "landed_with_error" ||
    kind === "expired" ||
    kind === "reverted"
  );
}

export function buildEvmFixedPriceBuyCall(args: {
  address: `0x${string}`;
  tokenId: string;
  chainId: KargainWriteUnionChainId;
  value?: bigint;
}): FixedPriceBuyEvmCall {
  return {
    address: args.address,
    abi: FixedPriceConsignmentAbi,
    functionName: "buy",
    args: [BigInt(args.tokenId)],
    chainId: args.chainId,
    ...(args.value != null ? { value: args.value } : {}),
  };
}

/** Native BuyWithLimit metas — processor / ADR 0026 §g order. */
export function assembleFixedPriceBuyAccounts(args: {
  buyer: string;
  config: string;
  consignment: string;
  binding: string;
  passportConfig: string;
  asset: string;
  custody: string;
  platform: string;
  seller: string;
  agent: string;
  recall: string;
  system: string;
  payer: string;
  escrow: string;
  core: string;
  answerLeave: string;
  answerOpen: string;
  answerFunder: string;
}): SvmWriteAccountMeta[] {
  return [
    { address: args.buyer, role: AccountRole.WRITABLE_SIGNER },
    { address: args.config, role: AccountRole.READONLY },
    { address: args.consignment, role: AccountRole.WRITABLE },
    { address: args.binding, role: AccountRole.READONLY },
    { address: args.passportConfig, role: AccountRole.READONLY },
    { address: args.asset, role: AccountRole.WRITABLE },
    { address: args.custody, role: AccountRole.READONLY },
    { address: args.platform, role: AccountRole.WRITABLE },
    { address: args.seller, role: AccountRole.WRITABLE },
    { address: args.agent, role: AccountRole.WRITABLE },
    { address: args.recall, role: AccountRole.WRITABLE },
    { address: args.system, role: AccountRole.READONLY },
    { address: args.payer, role: AccountRole.WRITABLE_SIGNER },
    { address: args.escrow, role: AccountRole.WRITABLE },
    { address: args.core, role: AccountRole.READONLY },
    { address: args.answerLeave, role: AccountRole.WRITABLE },
    { address: args.answerOpen, role: AccountRole.WRITABLE },
    { address: args.answerFunder, role: AccountRole.WRITABLE },
  ];
}

function remainderInRentBand(remainder: bigint, rentMin: bigint): boolean {
  return remainder > 0n && remainder < rentMin;
}

async function estimateBuyDisclosure(args: {
  stack: SvmCommercialActiveStack;
  plan: FixedPriceBuySvmPlan;
  snapshot: FixedPriceSvmLotSnapshot;
  fetchRent: FetchRentFn;
  fetchFee: FetchFeeFn;
  fetchBlockhash?: Parameters<typeof sendSvmInstruction>[0]["fetchBlockhash"];
}): Promise<
  | { ok: true; disclosure: FixedPriceBuyDisclosure; emptyRent: bigint }
  | { ok: false; cause: FixedPriceBuyCause; detail: string }
> {
  const unit = nativeUnitOf(args.stack);
  let escrowRent = 0n;
  if (!args.snapshot.escrowExists) {
    const rent = await args.fetchRent(ESCROW_VAULT_SPACE);
    if (!rent.ok) {
      return { ok: false, cause: "rent_unavailable", detail: rent.detail };
    }
    escrowRent = rent.lamports;
  }
  const compiled = await compileSvmInstructionMessage({
    stack: args.stack,
    programId: args.plan.programId,
    data: args.plan.data,
    accounts: args.plan.accounts,
    feePayer: args.plan.feePayer,
    fetchBlockhash: args.fetchBlockhash,
  });
  if (!compiled.ok) {
    return { ok: false, cause: "fee_unavailable", detail: compiled.detail };
  }
  const messageBase64 = Buffer.from(compiled.messageBytes).toString("base64");
  const fee = await args.fetchFee(messageBase64);
  if (!fee.ok) {
    return { ok: false, cause: "fee_unavailable", detail: fee.detail };
  }
  const price = args.snapshot.lot.price;
  const gross = price + escrowRent + fee.lamports;
  const drain = args.snapshot.escrowExists ? 0n : args.snapshot.escrowDustLamports;
  const total = drain >= gross ? 0n : gross - drain;
  const empty = await args.fetchRent(EMPTY_ACCOUNT_SPACE);
  if (!empty.ok) {
    return { ok: false, cause: "rent_unavailable", detail: empty.detail };
  }
  return {
    ok: true,
    emptyRent: empty.lamports,
    disclosure: {
      price,
      escrowRent,
      messageFee: fee.lamports,
      total,
      priceLabel: formatNativeAmountLabeled(price, unit),
      escrowRentLabel: formatNativeAmountLabeled(escrowRent, unit),
      messageFeeLabel: formatNativeAmountLabeled(fee.lamports, unit),
      totalLabel: formatNativeAmountLabeled(total, unit),
      priorityFeeNote: FIXED_PRICE_BUY_PRIORITY_FEE_NOTE,
    },
  };
}

async function assertBuyAffordability(args: {
  snapshot: FixedPriceSvmLotSnapshot;
  disclosure: FixedPriceBuyDisclosure;
  emptyRent: bigint;
  buyer: string;
  fetchLamports: FetchLamportsFn;
  namespace: number;
}): Promise<{ ok: true } | { ok: false; cause: FixedPriceBuyCause; detail: string }> {
  const buyerBal = await args.fetchLamports(args.buyer);
  if (!buyerBal.ok) {
    return { ok: false, cause: "balance_unavailable", detail: buyerBal.detail };
  }
  if (buyerBal.lamports < args.disclosure.total) {
    return {
      ok: false,
      cause: "insufficient_sol",
      detail: `need ${args.disclosure.total} have ${buyerBal.lamports}`,
    };
  }
  const remainder = buyerBal.lamports - args.disclosure.total;
  if (remainderInRentBand(remainder, args.emptyRent)) {
    return {
      ok: false,
      cause: "remainder_below_rent",
      detail: `remainder ${remainder} below empty-account rent ${args.emptyRent}`,
    };
  }

  const share = sellerShareFromLotFee({
    price: args.snapshot.lot.price,
    platformFeeBps: args.snapshot.lot.platformFeeBps,
  });
  const platformShare =
    share.status === "known" ? args.snapshot.lot.price - share.amount : 0n;
  const sellerShare = share.status === "known" ? share.amount : args.snapshot.lot.price;

  const answerRent =
    args.snapshot.answerLeaveLamports + args.snapshot.answerOpenLamports;
  const payouts: Array<{ address: string; credit: bigint }> = [
    { address: args.snapshot.lot.seller, credit: sellerShare },
    { address: args.snapshot.config.platformRecipient, credit: platformShare },
    { address: args.snapshot.answerFunder, credit: 0n },
  ];
  const seen = new Set<string>();
  for (const payout of payouts) {
    if (seen.has(payout.address)) continue;
    seen.add(payout.address);
    if (protocolAddressesEqual(args.namespace, payout.address, args.buyer)) {
      continue;
    }
    const funderCredit = protocolAddressesEqual(
      args.namespace,
      payout.address,
      args.snapshot.answerFunder,
    )
      ? answerRent
      : 0n;
    const credit = payout.credit + funderCredit;
    if (credit === 0n) continue;
    const bal = await args.fetchLamports(payout.address);
    if (!bal.ok) {
      return { ok: false, cause: "balance_unavailable", detail: bal.detail };
    }
    const post = bal.lamports + credit;
    if (remainderInRentBand(post, args.emptyRent)) {
      return {
        ok: false,
        cause: "payout_below_rent",
        detail: `${payout.address} post-tx ${post} below rent ${args.emptyRent}`,
      };
    }
  }
  return { ok: true };
}

function expectedMismatch(
  snapshot: FixedPriceSvmLotSnapshot,
  expected: { seller: string; asset: string; price: bigint },
  namespace: number,
  pausedCheck: boolean,
  agentCause: "agent_lot_not_supported" | "became_agented",
): { cause: FixedPriceBuyCause; detail: string; price?: bigint } | null {
  const refuse = svmLotBuyRefuseReason(snapshot.lot);
  if (refuse === "lot_closed") {
    return { cause: "lot_closed", detail: "lot is not offered" };
  }
  if (refuse === "agent_lot_not_supported") {
    return { cause: agentCause, detail: "lot is agented" };
  }
  if (refuse != null) {
    return { cause: refuse, detail: refuse };
  }
  if (!protocolAddressesEqual(namespace, snapshot.lot.seller, expected.seller)) {
    return { cause: "seller_changed", detail: "seller changed" };
  }
  if (!protocolAddressesEqual(namespace, snapshot.lot.asset, expected.asset)) {
    return { cause: "asset_changed", detail: "settlement asset changed" };
  }
  if (pausedCheck && snapshot.config.paused) {
    return { cause: "mode_paused", detail: "fixed-price mode is paused" };
  }
  if (snapshot.lot.price > expected.price) {
    return {
      cause: "price_above_shown",
      detail: `price ${snapshot.lot.price} above shown ${expected.price}`,
      price: snapshot.lot.price,
    };
  }
  return null;
}

export async function planFixedPriceBuy(input: {
  account: ActiveAccount;
  chainId: number;
  tokenId: string;
  shownPrice: bigint;
  shownSeller: string;
  shownAsset: string;
  registry?: CommercialRegistry;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
  fetchLamports?: FetchLamportsFn;
  fetchRent?: FetchRentFn;
  fetchFee?: FetchFeeFn;
  fetchBlockhash?: Parameters<typeof sendSvmInstruction>[0]["fetchBlockhash"];
  evmValue?: bigint;
}): Promise<PlanFixedPriceBuyResult> {
  const avail = txWriteAvailabilityForCapability(
    input.account,
    "fixed_price_buy",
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

  if (input.shownPrice <= 0n || input.shownPrice > U64_MAX) {
    return { ok: false, cause: "invalid_price", detail: "price must be a positive u64" };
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
      const call = buildEvmFixedPriceBuyCall({
        address,
        tokenId: input.tokenId,
        chainId: wagmiChainOfStack(stack),
        value: input.evmValue,
      });
      return { ok: true, vm: "evm", call };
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
    return {
      ok: false,
      cause: snapshotResult.cause,
      detail: snapshotResult.detail,
    };
  }
  const snapshot = snapshotResult.snapshot;
  const mismatch = expectedMismatch(
    snapshot,
    { seller: input.shownSeller, asset: input.shownAsset, price: input.shownPrice },
    Number(stack.namespace),
    true,
    "agent_lot_not_supported",
  );
  if (mismatch != null) return { ok: false, ...mismatch };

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
    variant: "BuyWithLimit",
    fields: {
      token_id: tokenBytes,
      settlement_asset: svmAddressBytes32(
        isSvmNativeSettlementAsset(snapshot.lot.asset)
          ? SVM_NATIVE_SETTLEMENT_ASSET
          : snapshot.lot.asset,
      ),
      max_amount: input.shownPrice,
    },
  });
  if (!encoded.ok) {
    return { ok: false, cause: "encode_failed", detail: `${encoded.cause}:${encoded.detail}` };
  }

  const buyer = input.account.address;
  const accounts = assembleFixedPriceBuyAccounts({
    buyer,
    config: snapshot.configPda,
    consignment: snapshot.consignment,
    binding: snapshot.binding,
    passportConfig: snapshot.passportConfig,
    asset: snapshot.assetPda,
    custody: snapshot.custody,
    platform: snapshot.config.platformRecipient,
    seller: snapshot.lot.seller,
    agent: snapshot.lot.agent,
    recall: snapshot.recall,
    system: systemProgramId(),
    payer: buyer,
    escrow: snapshot.escrow,
    core: mplCoreProgramId(),
    answerLeave: snapshot.answerLeave,
    answerOpen: snapshot.answerOpen,
    answerFunder: snapshot.answerFunder,
  });

  const plan: FixedPriceBuySvmPlan = {
    programId: mode.address,
    data: encoded.data,
    accounts,
    feePayer: buyer,
  };

  const estimated = await estimateBuyDisclosure({
    stack,
    plan,
    snapshot,
    fetchRent: input.fetchRent ?? fetchProductSvmRentExemption,
    fetchFee: input.fetchFee ?? fetchProductSvmFeeForMessage,
    fetchBlockhash: input.fetchBlockhash,
  });
  if (!estimated.ok) return estimated;

  const afford = await assertBuyAffordability({
    snapshot,
    disclosure: estimated.disclosure,
    emptyRent: estimated.emptyRent,
    buyer,
    fetchLamports: input.fetchLamports ?? fetchProductSvmBalance,
    namespace: Number(stack.namespace),
  });
  if (!afford.ok) return afford;

  return { ok: true, vm: "svm", plan, disclosure: estimated.disclosure };
}

export async function executeFixedPriceBuy(input: {
  account: ActiveAccount;
  chainId: number;
  tokenId: string;
  shownPrice: bigint;
  shownSeller: string;
  shownAsset: string;
  writeEvmContract: WriteEvmBuyFn;
  registry?: CommercialRegistry;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
  fetchLamports?: FetchLamportsFn;
  fetchRent?: FetchRentFn;
  fetchFee?: FetchFeeFn;
  svmPort?: SvmSignAndSendPort;
  fetchBlockhash?: Parameters<typeof sendSvmInstruction>[0]["fetchBlockhash"];
  evmValue?: bigint;
}): Promise<WriteSubmission> {
  const planned = await planFixedPriceBuy(input);
  if (!planned.ok) {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceBuy",
      cause: planned.cause,
      detail: planned.detail,
      wanted: planned.wanted,
      price: planned.price,
      namespace: input.chainId,
    });
  }

  if (planned.vm === "evm") {
    return input.writeEvmContract(planned.call);
  }

  if (input.svmPort == null) {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceBuy",
      cause: "no_connected_account",
    });
  }

  const stack = commercialActive(input.chainId, input.registry);
  if (stack == null || stack.vm !== "svm") {
    throw new SvmWriteOwnerRefusal({
      owner: "fixedPriceBuy",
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
    if (sent.cause === "wallet_rejected") {
      throwSvmWriteSendRefusal("fixedPriceBuy", sent);
    }
    const named = await diagnoseFixedPriceBuyStop(input);
    if (named != null) throw named;
    throwSvmWriteSendRefusal("fixedPriceBuy", sent);
  }
  return sent.submission;
}

/**
 * After a known failure (wallet send refused, landed with an error, or
 * expired), re-read the lot and name the cause that read finds.
 * Unknown status is not a stop and does not call this.
 */
export async function diagnoseFixedPriceBuyStop(input: {
  chainId: number;
  tokenId: string;
  shownPrice: bigint;
  shownSeller: string;
  shownAsset: string;
  registry?: CommercialRegistry;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
}): Promise<SvmWriteOwnerRefusal | null> {
  const stack = commercialActive(input.chainId, input.registry);
  if (stack == null || stack.vm !== "svm") return null;
  const mode = resolveCommerceMode("fixedPrice", input.chainId, input.registry);
  if (mode.status !== "configured") return null;
  const again = await readFixedPriceSvmLotSnapshot({
    stack,
    modeProgramId: mode.address,
    tokenId: input.tokenId,
    fetchAccountData: input.fetchAccountData,
    derivePda: input.derivePda,
  });
  if (!again.ok && again.cause === "lot_closed") {
    return new SvmWriteOwnerRefusal({
      owner: "fixedPriceBuy",
      cause: "lot_closed",
      detail: again.detail,
      namespace: input.chainId,
    });
  }
  if (!again.ok) return null;
  const mismatch = expectedMismatch(
    again.snapshot,
    {
      seller: input.shownSeller,
      asset: input.shownAsset,
      price: input.shownPrice,
    },
    Number(stack.namespace),
    true,
    "became_agented",
  );
  if (mismatch == null) return null;
  return new SvmWriteOwnerRefusal({
    owner: "fixedPriceBuy",
    cause: mismatch.cause === "price_above_shown" ? "price_raised" : mismatch.cause,
    detail: mismatch.detail,
    price: mismatch.price ?? again.snapshot.lot.price,
    namespace: input.chainId,
  });
}
