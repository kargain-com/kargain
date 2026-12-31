/**
 * Sole typed throw for SVM product write owners inside `runTx` writeFns.
 * Causes cross as values — never `new Error("… refused: …")` sentence throws.
 */

import {
  wrongVmActionCopy,
  type WalletFamilyWanted,
} from "@/lib/web3/active-account";
import {
  commercialActive,
  nativeUnitOf,
  unresolvedNamespaceCopy,
} from "@/lib/web3/commercial-active";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";
import { surfaceSupportCauseCopy } from "@/lib/web3/surface-support";
import {
  type SendSvmInstructionCause,
  type SendSvmInstructionResult,
} from "@/lib/web3/svm-write-adapter";
import { walletRejectionCopy } from "@/lib/web3/wallet-rejection";

export type SvmWriteOwnerId =
  | "setPassportUri"
  | "openChallenge"
  | "withdrawChallenge"
  | "concludeChallenge"
  | "judgeChallenge"
  | "reportPassportDiscrepancy"
  | "appendPassportRecord"
  | "appendPassportAttestation"
  | "verifyPassport"
  | "setVerificationFee"
  | "openFixedPriceConsignment"
  | "fixedPriceBuy"
  | "fixedPriceOwnerWithdraw";

/** Plan + send causes thrown by the SVM write owners. */
export type SvmWriteOwnerRefusalCause =
  | SendSvmInstructionCause
  | "disconnected"
  | "wrong_vm"
  | "unresolved_namespace"
  | "not_in_program"
  | "product_owner_owed"
  | "authority_only"
  | "mode_not_configured"
  | "invalid_token_id"
  | "invalid_outcome"
  | "invalid_price"
  | "invalid_fee"
  | "deposit_unknown"
  | "encode_failed"
  | "pda_failed"
  | "state_unavailable"
  | "state_decode_failed"
  | "recipient_unresolved"
  | "recipient_decode_failed"
  | "fiat_not_supported"
  | "settlement_not_native"
  | "encumbrance_seed_required"
  | "config_unavailable"
  | "config_decode_failed"
  | "send_failed"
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
  | "answers_unavailable"
  | "answers_decode_failed"
  | "funder_mismatch"
  | "fee_unavailable"
  | "rent_unavailable"
  | "balance_unavailable"
  | "not_seller";

export class SvmWriteOwnerRefusal extends Error {
  readonly owner: SvmWriteOwnerId;
  readonly cause: SvmWriteOwnerRefusalCause;
  readonly detail: string | undefined;
  readonly error: unknown | undefined;
  readonly wanted: WalletFamilyWanted | undefined;
  readonly price: bigint | undefined;
  readonly namespace: number | undefined;

  constructor(args: {
    owner: SvmWriteOwnerId;
    cause: SvmWriteOwnerRefusalCause;
    detail?: string;
    error?: unknown;
    wanted?: WalletFamilyWanted;
    price?: bigint;
    namespace?: number;
  }) {
    super(args.cause);
    this.name = "SvmWriteOwnerRefusal";
    this.owner = args.owner;
    this.cause = args.cause;
    this.detail = args.detail;
    this.error = args.error;
    this.wanted = args.wanted;
    this.price = args.price;
    this.namespace = args.namespace;
  }
}

export function isSvmWriteOwnerRefusal(
  err: unknown,
): err is SvmWriteOwnerRefusal {
  return err instanceof SvmWriteOwnerRefusal;
}

/** Throw a typed refusal from a failed {@link sendSvmInstruction}. */
export function throwSvmWriteSendRefusal(
  owner: SvmWriteOwnerId,
  sent: Extract<SendSvmInstructionResult, { ok: false }>,
): never {
  if (sent.cause === "wallet_send_failed") {
    throw new SvmWriteOwnerRefusal({
      owner,
      cause: "wallet_send_failed",
      error: sent.error,
    });
  }
  throw new SvmWriteOwnerRefusal({
    owner,
    cause: sent.cause,
    detail: sent.detail,
  });
}

/**
 * Sole sentence owner for {@link SvmWriteOwnerRefusal}.
 * Never renders `err.message` / `detail` as user copy.
 */
export function svmWriteOwnerRefusalCopy(
  refusal: SvmWriteOwnerRefusal,
): string {
  switch (refusal.cause) {
    case "wallet_rejected":
      return walletRejectionCopy();
    case "disconnected":
      return "Connect a wallet to send this transaction.";
    case "wrong_vm":
      return refusal.wanted != null
        ? wrongVmActionCopy(refusal.wanted)
        : "Switch to a wallet that matches this network.";
    case "unresolved_namespace":
      return unresolvedNamespaceCopy();
    case "not_in_program":
      return surfaceSupportCauseCopy("not_in_program");
    case "product_owner_owed":
      return surfaceSupportCauseCopy("product_owner_owed");
    case "authority_only":
      return surfaceSupportCauseCopy("authority_only");
    case "no_connected_account":
      return "Connect a Solana wallet to continue.";
    case "wallet_cannot_sign_and_send":
      return "This wallet cannot sign and send on Solana.";
    case "wallet_send_failed":
      return "The wallet could not send this transaction. Try again.";
    case "wallet_returned_no_signature":
      return "The wallet returned no signature.";
    case "signature_not_64_bytes":
      return "The wallet returned an invalid signature.";
    case "blockhash_unavailable":
      return "Could not fetch a recent blockhash. Try again.";
    case "blockhash_expired":
      return "The blockhash expired before send. Try again.";
    case "unregistered_program":
      return "This program is not registered on the selected network.";
    case "empty_instruction_data":
      return "Could not build the instruction.";
    case "missing_wallet_standard_chain":
      return "This network has no Wallet Standard chain id.";
    case "mode_not_configured":
      return "This commerce mode is not configured on this network.";
    case "invalid_token_id":
      return "Invalid passport id.";
    case "invalid_outcome":
      return "Invalid challenge outcome.";
    case "invalid_price":
      return "Invalid price.";
    case "invalid_fee":
      return "Invalid verification fee.";
    case "deposit_unknown":
      return "Challenge bond amount is unknown. Try again.";
    case "encode_failed":
      return "Could not build the instruction.";
    case "pda_failed":
      return "Could not derive program accounts.";
    case "state_unavailable":
      return "Passport state could not be read. Try again.";
    case "state_decode_failed":
      return "Passport state on chain could not be decoded.";
    case "recipient_unresolved":
      return "Bond recipient could not be resolved. Try again.";
    case "recipient_decode_failed":
      return "Bond recipient on chain could not be decoded.";
    case "fiat_not_supported":
      return "Fiat denomination is not supported on Solana.";
    case "settlement_not_native":
      return "Only native settlement is supported on Solana.";
    case "encumbrance_seed_required":
      return "Encumbrance seed is required for this write.";
    case "config_unavailable":
      return "Config could not be read. Try again.";
    case "config_decode_failed":
      return "Config on chain could not be decoded.";
    case "send_failed":
      return "The wallet could not send this transaction. Try again.";
    case "lot_closed":
      return "This lot is no longer listed.";
    case "seller_changed":
      return "The seller of this lot changed. Refresh and try again.";
    case "became_agented":
      return "This lot is now listed through an agent and cannot be bought here.";
    case "asset_changed":
      return "The settlement asset of this lot changed. Refresh and try again.";
    case "mode_paused":
      return "Buying is paused on this network.";
    case "price_above_shown":
    case "price_raised": {
      if (refusal.price != null && refusal.namespace != null) {
        const stack = commercialActive(refusal.namespace);
        if (stack != null) {
          return `The asking price is now ${formatNativeAmountLabeled(refusal.price, nativeUnitOf(stack))}.`;
        }
      }
      return "The asking price rose. Refresh and try again.";
    }
    case "agent_lot_not_supported":
      return refusal.owner === "fixedPriceOwnerWithdraw"
        ? "Agent lots cannot be taken back on this network yet."
        : "Agent lots cannot be bought on this network yet.";
    case "token_lot_not_supported":
      return "Token settlement is not supported on this network yet.";
    case "usd_price_not_supported":
      return "USD prices are not supported on this network yet.";
    case "insufficient_sol":
      return "Not enough SOL to cover the price, rent, and network fee.";
    case "remainder_below_rent":
      return "This purchase would leave a SOL remainder below the empty-account rent minimum.";
    case "payout_below_rent":
      return "A payout would leave an account below the empty-account rent minimum.";
    case "lot_unavailable":
      return "The lot could not be read. Try again.";
    case "lot_decode_failed":
      return "The lot on chain could not be decoded.";
    case "answers_unavailable":
      return "Encumbrance answers could not be read. Try again.";
    case "answers_decode_failed":
      return "Encumbrance answers on chain could not be decoded.";
    case "funder_mismatch":
      return "Encumbrance answers record different funders.";
    case "fee_unavailable":
      return "The network fee could not be read. Try again.";
    case "rent_unavailable":
      return "Account rent could not be read. Try again.";
    case "balance_unavailable":
      return "The SOL balance could not be read. Try again.";
    case "not_seller":
      return "Only the listing seller can delist this lot.";
    default: {
      const _never: never = refusal.cause;
      return _never;
    }
  }
}
