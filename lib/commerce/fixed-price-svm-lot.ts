/**
 * Shared SVM FixedPrice lot snapshot for buy and owner-withdraw.
 * Re-reads the lot, mode config, and both encumbrance answers before the
 * wallet opens. Answer rent returns to the recorded funder.
 */

import {
  CONSIGNMENT_PHASE,
  ENCUMBRANCE_INTENT,
  parseConsignmentPhase,
} from "@/lib/commerce/consignment";
import { DENOMINATION_KIND, parseDenominationKind } from "@/lib/commerce/denomination";
import {
  isSvmNativeSettlementAsset,
  SVM_NATIVE_SETTLEMENT_ASSET,
} from "@/lib/commerce/listing-settlement-display";
import {
  decodeCommerceConfig,
  decodeConsignmentRecord,
  decodeEncumbranceAnswer,
  decodePassportConfig,
  type CommerceConfigDecoded,
  type ConsignmentRecordDecoded,
} from "@/lib/svm/decode-account-state";
import { deriveSvmPda, type DeriveSvmPdaResult, type PdaSeedValue } from "@/lib/svm/derive-pda";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { systemProgramId } from "@/lib/svm/foreign-programs";
import type { SvmCommercialActiveStack } from "@/lib/web3/commercial-active";
import type { SvmAccountData } from "@/lib/web3/svm-rpc";
import {
  fetchProductSvmAccountData,
  type FetchSvmAccountDataResult,
} from "@/lib/web3/svm-rpc";
import { svmPubkeyToBytes32 } from "@/lib/web3/protocol-address";
import { hexToBytes } from "@/lib/svm/decode-account-state";

export type FetchSvmAccountDataFn = (
  account: string,
) => Promise<FetchSvmAccountDataResult>;

export type FixedPriceSvmDerivePda = (input: {
  recipe: string;
  programId: string;
  seeds?: Record<string, PdaSeedValue>;
}) => Promise<DeriveSvmPdaResult>;

export const ESCROW_VAULT_SPACE = 1;
export const EMPTY_ACCOUNT_SPACE = 0;

export type FixedPriceSvmLotSnapshot = {
  tokenBytes: Uint8Array;
  lot: ConsignmentRecordDecoded;
  config: CommerceConfigDecoded;
  seedPrefix: Uint8Array;
  consignment: string;
  configPda: string;
  binding: string;
  passportConfig: string;
  assetPda: string;
  custody: string;
  recall: string;
  escrow: string;
  answerLeave: string;
  answerOpen: string;
  answerFunder: string;
  /** True only when the mode program owns the escrow vault. */
  escrowExists: boolean;
  /** Lamports at the escrow address when it is not yet a program vault. */
  escrowDustLamports: bigint;
  answerLeaveLamports: bigint;
  answerOpenLamports: bigint;
};

export type ReadFixedPriceSvmLotCause =
  | "invalid_token_id"
  | "pda_failed"
  | "lot_unavailable"
  | "lot_decode_failed"
  | "lot_closed"
  | "config_unavailable"
  | "config_decode_failed"
  | "encumbrance_seed_required"
  | "answers_unavailable"
  | "answers_decode_failed"
  | "funder_mismatch";

export type ReadFixedPriceSvmLotResult =
  | { ok: true; snapshot: FixedPriceSvmLotSnapshot }
  | { ok: false; cause: ReadFixedPriceSvmLotCause; detail: string };

function pubkeyBytes(base58: string): Uint8Array {
  return hexToBytes(svmPubkeyToBytes32(base58).slice(2));
}

export function svmAddressBytes32(base58: string): Uint8Array {
  return pubkeyBytes(base58);
}

export function isSvmDirectAgent(agent: string): boolean {
  return agent === SVM_NATIVE_SETTLEMENT_ASSET;
}

export async function readFixedPriceSvmLotSnapshot(args: {
  stack: SvmCommercialActiveStack;
  modeProgramId: string;
  tokenId: string;
  fetchAccountData?: FetchSvmAccountDataFn;
  derivePda?: FixedPriceSvmDerivePda;
}): Promise<ReadFixedPriceSvmLotResult> {
  const fetch = args.fetchAccountData ?? fetchProductSvmAccountData;
  const derive = args.derivePda ?? deriveSvmPda;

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

  const passport = args.stack.karPassport;
  const mode = args.modeProgramId;
  const tokenSeeds = { token_id: tokenBytes };

  const passportConfigPda = await derive({
    recipe: "kar-passport/config",
    programId: passport,
  });
  if (!passportConfigPda.ok) {
    return { ok: false, cause: "pda_failed", detail: `${passportConfigPda.cause}:${passportConfigPda.detail}` };
  }
  const passportConfigFetch = await fetch(passportConfigPda.address);
  if (!passportConfigFetch.ok) {
    return { ok: false, cause: "config_unavailable", detail: `${passportConfigFetch.cause}:${passportConfigFetch.detail}` };
  }
  const passportConfig = decodePassportConfig(passportConfigFetch.value.data);
  if (!passportConfig.ok) {
    return { ok: false, cause: "config_decode_failed", detail: `${passportConfig.cause}:${passportConfig.detail}` };
  }
  const source = passportConfig.value.encumbranceSources.find(
    (s) => s.programId === mode,
  );
  if (source == null || source.seedPrefixBytes.length === 0) {
    return {
      ok: false,
      cause: "encumbrance_seed_required",
      detail: `FixedPrice ${mode} not in PassportConfig sources`,
    };
  }
  const seedPrefix = Uint8Array.from(source.seedPrefixBytes);

  const [
    configPda,
    consignPda,
    bindingPda,
    custodyPda,
    assetPda,
    recallPda,
    escrowPda,
    answerLeavePda,
    answerOpenPda,
  ] = await Promise.all([
    derive({ recipe: "kargain-consignment-base/config", programId: mode }),
    derive({
      recipe: "kargain-consignment-base/consignment",
      programId: mode,
      seeds: tokenSeeds,
    }),
    derive({ recipe: "kargain-consignment-base/passport_binding", programId: mode }),
    derive({ recipe: "kargain-consignment-base/custody_authority", programId: mode }),
    derive({ recipe: "kar-passport/asset", programId: passport, seeds: tokenSeeds }),
    derive({
      recipe: "kargain-consignment-base/recall",
      programId: mode,
      seeds: tokenSeeds,
    }),
    derive({
      recipe: "kargain-claimable-payouts/escrow",
      programId: mode,
      seeds: { consignment_id: tokenBytes },
    }),
    derive({
      recipe: "kargain-encumbrance/answer",
      programId: mode,
      seeds: {
        seed_prefix: seedPrefix,
        token_id: tokenBytes,
        intent: ENCUMBRANCE_INTENT.LeaveChain,
      },
    }),
    derive({
      recipe: "kargain-encumbrance/answer",
      programId: mode,
      seeds: {
        seed_prefix: seedPrefix,
        token_id: tokenBytes,
        intent: ENCUMBRANCE_INTENT.OpenConsignment,
      },
    }),
  ]);

  for (const pda of [
    configPda,
    consignPda,
    bindingPda,
    custodyPda,
    assetPda,
    recallPda,
    escrowPda,
    answerLeavePda,
    answerOpenPda,
  ]) {
    if (!pda.ok) {
      return { ok: false, cause: "pda_failed", detail: `${pda.cause}:${pda.detail}` };
    }
  }
  if (
    !configPda.ok ||
    !consignPda.ok ||
    !bindingPda.ok ||
    !custodyPda.ok ||
    !assetPda.ok ||
    !recallPda.ok ||
    !escrowPda.ok ||
    !answerLeavePda.ok ||
    !answerOpenPda.ok
  ) {
    return { ok: false, cause: "pda_failed", detail: "unreachable" };
  }

  const [lotFetch, configFetch, leaveFetch, openFetch, escrowFetch] =
    await Promise.all([
      fetch(consignPda.address),
      fetch(configPda.address),
      fetch(answerLeavePda.address),
      fetch(answerOpenPda.address),
      fetch(escrowPda.address),
    ]);

  if (!lotFetch.ok) {
    return { ok: false, cause: "lot_unavailable", detail: `${lotFetch.cause}:${lotFetch.detail}` };
  }
  const lot = decodeConsignmentRecord(lotFetch.value.data);
  if (!lot.ok) {
    return { ok: false, cause: "lot_decode_failed", detail: `${lot.cause}:${lot.detail}` };
  }
  // Close paths refund and close both obligation answers (`T-close-answers`).
  // A closed lot must name `lot_closed` even when those answers are gone.
  if (!svmLotIsOffered(lot.value)) {
    return { ok: false, cause: "lot_closed", detail: "lot is not offered" };
  }
  if (!configFetch.ok) {
    return { ok: false, cause: "config_unavailable", detail: `${configFetch.cause}:${configFetch.detail}` };
  }
  const config = decodeCommerceConfig(configFetch.value.data);
  if (!config.ok) {
    return { ok: false, cause: "config_decode_failed", detail: `${config.cause}:${config.detail}` };
  }
  if (!leaveFetch.ok) {
    return {
      ok: false,
      cause: "answers_unavailable",
      detail: `${leaveFetch.cause}:${leaveFetch.detail}`,
    };
  }
  if (!openFetch.ok) {
    return {
      ok: false,
      cause: "answers_unavailable",
      detail: `${openFetch.cause}:${openFetch.detail}`,
    };
  }
  if (!escrowFetch.ok && escrowFetch.cause !== "account_not_found") {
    return {
      ok: false,
      cause: "lot_unavailable",
      detail: `${escrowFetch.cause}:${escrowFetch.detail}`,
    };
  }
  const escrowAccount: SvmAccountData | null = escrowFetch.ok
    ? escrowFetch.value
    : null;
  const escrowExists =
    escrowAccount != null &&
    escrowAccount.owner === mode &&
    escrowAccount.data.byteLength > 0;
  const escrowNothing =
    escrowAccount == null ||
    (escrowAccount.owner === systemProgramId() &&
      escrowAccount.data.byteLength === 0);
  if (!escrowExists && !escrowNothing) {
    return {
      ok: false,
      cause: "lot_unavailable",
      detail: "escrow address is occupied",
    };
  }
  const escrowDustLamports =
    escrowExists || escrowAccount == null ? 0n : escrowAccount.lamports;
  const leave = decodeEncumbranceAnswer(leaveFetch.value.data);
  const open = decodeEncumbranceAnswer(openFetch.value.data);
  if (!leave.ok) {
    return {
      ok: false,
      cause: "answers_decode_failed",
      detail: `${leave.cause}:${leave.detail}`,
    };
  }
  if (!open.ok) {
    return {
      ok: false,
      cause: "answers_decode_failed",
      detail: `${open.cause}:${open.detail}`,
    };
  }
  if (leave.value.funder !== open.value.funder) {
    return {
      ok: false,
      cause: "funder_mismatch",
      detail: "leave and open answers record different funders",
    };
  }

  return {
    ok: true,
    snapshot: {
      tokenBytes,
      lot: lot.value,
      config: config.value,
      seedPrefix,
      consignment: consignPda.address,
      configPda: configPda.address,
      binding: bindingPda.address,
      passportConfig: passportConfigPda.address,
      assetPda: assetPda.address,
      custody: custodyPda.address,
      recall: recallPda.address,
      escrow: escrowPda.address,
      answerLeave: answerLeavePda.address,
      answerOpen: answerOpenPda.address,
      answerFunder: leave.value.funder,
      escrowExists,
      escrowDustLamports,
      answerLeaveLamports: leaveFetch.value.lamports,
      answerOpenLamports: openFetch.value.lamports,
    },
  };
}

export function svmLotIsOffered(lot: ConsignmentRecordDecoded): boolean {
  return parseConsignmentPhase(lot.phase) === CONSIGNMENT_PHASE.Offered;
}

export function svmLotBuyRefuseReason(lot: ConsignmentRecordDecoded):
  | "lot_closed"
  | "agent_lot_not_supported"
  | "token_lot_not_supported"
  | "usd_price_not_supported"
  | null {
  if (!svmLotIsOffered(lot)) return "lot_closed";
  if (!isSvmDirectAgent(lot.agent)) return "agent_lot_not_supported";
  const kind = parseDenominationKind(lot.kind);
  if (kind === DENOMINATION_KIND.Fiat) return "usd_price_not_supported";
  if (!isSvmNativeSettlementAsset(lot.asset)) return "token_lot_not_supported";
  return null;
}

/** Withdraw refuses a closed or agented lot. Token and USD lots stay withdrawable. */
export function svmLotWithdrawRefuseReason(lot: ConsignmentRecordDecoded):
  | "lot_closed"
  | "agent_lot_not_supported"
  | null {
  if (!svmLotIsOffered(lot)) return "lot_closed";
  if (!isSvmDirectAgent(lot.agent)) return "agent_lot_not_supported";
  return null;
}
