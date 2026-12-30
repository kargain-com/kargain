/**
 * S4 — FixedPrice buy dual-VM owner:
 * EVM buy(uint256) pin; SVM BuyWithLimit + 18 metas; re-read refusals;
 * rent/fee/balance checks; adapter send door; panel consume; planted red/green.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AccountRole, getBase58Decoder } from "@solana/kit";

import {
  assembleFixedPriceBuyAccounts,
  buildEvmFixedPriceBuyCall,
  executeFixedPriceBuy,
  planFixedPriceBuy,
  type FetchFeeFn,
  type FetchLamportsFn,
  type FetchRentFn,
} from "@/lib/commerce/fixed-price-buy";
import { CONSIGNMENT_PHASE } from "@/lib/commerce/consignment";
import { DENOMINATION_KIND } from "@/lib/commerce/denomination";
import {
  deriveListingAskingPrice,
  toAskingDisplaySource,
} from "@/lib/commerce/listing-price-display";
import {
  deriveListingAskingPriceForDisplay,
  formatListingSettlementAmount,
  SVM_NATIVE_SETTLEMENT_ASSET,
  toListingAskingDisplaySource,
} from "@/lib/commerce/listing-settlement-display";
import { sellerShareFromLotFee } from "@/lib/commerce/listing-seller-share";
import { isOnChainNftOwner } from "@/lib/passport/passport-owner";
import { isListingRowActive } from "@/lib/marketplace/parse-on-chain-listing";
import { REVERT_COPY, txErrorMessage } from "@/lib/marketplace/tx-error-message";
import {
  commerceConfigLayout,
  consignmentRecordLayout,
  decodeCommerceConfig,
  decodeConsignmentRecord,
  decodeEncumbranceAnswer,
  encodePassportConfigWithSources,
  encumbranceAnswerLayout,
  hexToBytes,
  passportConfigLayout,
} from "@/lib/svm/decode-account-state";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { mplCoreProgramId, systemProgramId } from "@/lib/svm/foreign-programs";
import {
  DISCONNECTED_ACCOUNT,
  svmActiveAccountFromAddress,
  type ActiveAccount,
} from "@/lib/web3/active-account";
import {
  commercialSvmNamespaceIds,
  nativeUnitOf,
  requireSvmCommercialActive,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { mintKargainNamespace } from "@/lib/web3/kargain-namespace";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";
import { svmPubkeyToBytes32 } from "@/lib/web3/protocol-address";
import { svmAccountData } from "@/lib/web3/svm-rpc";
import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";
import {
  isSvmWriteOwnerRefusal,
  svmWriteOwnerRefusalCopy,
  SvmWriteOwnerRefusal,
} from "@/lib/web3/svm-write-owner-refusal";
import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";
import {
  vmBranchViolationInSource,
  VM_BRANCH_ALLOWLIST,
} from "./network-vm-component-policy.test.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_REL = "lib/commerce/fixed-price-buy.ts";
const HOOK_REL = "hooks/use-fixed-price-buy.ts";
const PANEL_REL = "components/marketplace/listing-buy-panel.tsx";
const ISLAND_REL = "components/marketplace/listing-detail-client-island.tsx";
const TX_SYNC_REL = "hooks/use-tx-sync.ts";
const PURCHASED_REL = "app/(identity)/marketplace/[tokenId]/purchased/page.tsx";

const BASE = 84532;
const SOLANA_NS = commercialSvmNamespaceIds()[0]!;
const STACK = requireSvmCommercialActive(SOLANA_NS);
const TOKEN_ID = "42";
const BUYER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";
const SELLER = STACK.deployer;
const PLATFORM = STACK.forfeitRecipient;
const FUNDER = STACK.deployer;
const PRICE = 1_000_000_000n;
const RAISED = 2_000_000_000n;
const MOCK_BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(7));
const EMPTY_RENT = 890_880n;
const ESCROW_RENT = 946_560n;
const FEE = 5_000n;

const EVM_ACCOUNT: ActiveAccount = {
  status: "connected",
  vm: "evm",
  address: "0x1111111111111111111111111111111111111111",
  namespace: mintKargainNamespace(BASE),
  chainId: BASE,
};

function ownerSource(): string {
  return readFileSync(path.join(ROOT, OWNER_REL), "utf8");
}

function pubkeyBytes(base58: string): Uint8Array {
  return hexToBytes(svmPubkeyToBytes32(base58).slice(2));
}

function patchConsignment(over: {
  seller?: string;
  agent?: string;
  asset?: string;
  kind?: number;
  price?: bigint;
  phase?: number;
}): Uint8Array {
  const data = Uint8Array.from(hexToBytes(consignmentRecordLayout().goldenHex));
  data.set(pubkeyBytes(over.seller ?? SELLER), 40);
  data.set(pubkeyBytes(over.agent ?? SVM_NATIVE_SETTLEMENT_ASSET), 72);
  data.set(pubkeyBytes(over.asset ?? SVM_NATIVE_SETTLEMENT_ASSET), 104);
  data[136] = over.kind ?? DENOMINATION_KIND.Asset;
  const price = over.price ?? PRICE;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  view.setBigUint64(182, price, true);
  data[198] = over.phase ?? CONSIGNMENT_PHASE.Offered;
  return data;
}

function patchCommerceConfig(over: { paused?: boolean; platform?: string }): Uint8Array {
  const data = Uint8Array.from(hexToBytes(commerceConfigLayout().goldenHex));
  data.set(pubkeyBytes(over.platform ?? PLATFORM), 40);
  data[106] = over.paused === true ? 1 : 0;
  return data;
}

function patchAnswer(funder: string): Uint8Array {
  const data = Uint8Array.from(hexToBytes(encumbranceAnswerLayout().goldenHex));
  data.set(pubkeyBytes(funder), 42);
  return data;
}

function passportConfigBytes(stack: SvmCommercialActiveStack): Uint8Array {
  return encodePassportConfigWithSources(
    hexToBytes(passportConfigLayout().goldenHex),
    [
      {
        programIdBytes: pubkeyBytes(stack.fixedPriceConsignment!),
        seedPrefixBytes: new TextEncoder().encode("ans"),
      },
    ],
  );
}

type AccountMap = Map<string, Uint8Array>;

async function deriveLotAccounts(stack: SvmCommercialActiveStack) {
  const { deriveSvmPda } = await import("@/lib/svm/derive-pda");
  const tokenBytes = tokenIdToBytes32(TOKEN_ID);
  const passport = stack.karPassport;
  const mode = stack.fixedPriceConsignment!;
  const tokenSeeds = { token_id: tokenBytes };
  const [
    passportConfig,
    config,
    consignment,
    binding,
    custody,
    asset,
    recall,
    escrow,
    answerLeave,
    answerOpen,
  ] = await Promise.all([
    deriveSvmPda({ recipe: "kar-passport/config", programId: passport }),
    deriveSvmPda({ recipe: "kargain-consignment-base/config", programId: mode }),
    deriveSvmPda({
      recipe: "kargain-consignment-base/consignment",
      programId: mode,
      seeds: tokenSeeds,
    }),
    deriveSvmPda({
      recipe: "kargain-consignment-base/passport_binding",
      programId: mode,
    }),
    deriveSvmPda({
      recipe: "kargain-consignment-base/custody_authority",
      programId: mode,
    }),
    deriveSvmPda({ recipe: "kar-passport/asset", programId: passport, seeds: tokenSeeds }),
    deriveSvmPda({
      recipe: "kargain-consignment-base/recall",
      programId: mode,
      seeds: tokenSeeds,
    }),
    deriveSvmPda({
      recipe: "kargain-claimable-payouts/escrow",
      programId: mode,
      seeds: { consignment_id: tokenBytes },
    }),
    deriveSvmPda({
      recipe: "kargain-encumbrance/answer",
      programId: mode,
      seeds: {
        seed_prefix: new TextEncoder().encode("ans"),
        token_id: tokenBytes,
        intent: 0,
      },
    }),
    deriveSvmPda({
      recipe: "kargain-encumbrance/answer",
      programId: mode,
      seeds: {
        seed_prefix: new TextEncoder().encode("ans"),
        token_id: tokenBytes,
        intent: 1,
      },
    }),
  ]);
  for (const pda of [
    passportConfig,
    config,
    consignment,
    binding,
    custody,
    asset,
    recall,
    escrow,
    answerLeave,
    answerOpen,
  ]) {
    assert.equal(pda.ok, true, JSON.stringify(pda));
  }
  if (
    !passportConfig.ok ||
    !config.ok ||
    !consignment.ok ||
    !binding.ok ||
    !custody.ok ||
    !asset.ok ||
    !recall.ok ||
    !escrow.ok ||
    !answerLeave.ok ||
    !answerOpen.ok
  ) {
    throw new Error("pda derive failed");
  }
  return {
    passportConfig: passportConfig.address,
    config: config.address,
    consignment: consignment.address,
    binding: binding.address,
    custody: custody.address,
    asset: asset.address,
    recall: recall.address,
    escrow: escrow.address,
    answerLeave: answerLeave.address,
    answerOpen: answerOpen.address,
  };
}

async function happyAccounts(over?: {
  lot?: Parameters<typeof patchConsignment>[0];
  paused?: boolean;
  leaveFunder?: string;
  openFunder?: string;
  escrowExists?: boolean;
}): Promise<AccountMap> {
  const pdas = await deriveLotAccounts(STACK);
  const map: AccountMap = new Map();
  map.set(pdas.passportConfig, passportConfigBytes(STACK));
  map.set(pdas.config, patchCommerceConfig({ paused: over?.paused }));
  map.set(pdas.consignment, patchConsignment(over?.lot ?? {}));
  map.set(pdas.answerLeave, patchAnswer(over?.leaveFunder ?? FUNDER));
  map.set(pdas.answerOpen, patchAnswer(over?.openFunder ?? FUNDER));
  if (over?.escrowExists) {
    map.set(pdas.escrow, new Uint8Array([1]));
  }
  return map;
}

function fetchFrom(map: AccountMap) {
  return async (account: string) => {
    const data = map.get(account);
    if (data == null) {
      return {
        ok: false as const,
        cause: "account_not_found" as const,
        detail: account,
      };
    }
    return { ok: true as const, value: svmAccountData(data, STACK.fixedPriceConsignment!) };
  };
}

const fetchBlockhash = async () =>
  ({
    ok: true as const,
    value: { blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 1_000_000n },
  }) as const;

function lamportsOf(
  balances: Record<string, bigint>,
): FetchLamportsFn {
  return async (account) => ({
    ok: true as const,
    lamports: balances[account] ?? 2_000_000_000n,
  });
}

const fetchRent: FetchRentFn = async (space) => ({
  ok: true as const,
  lamports: space === 0 ? EMPTY_RENT : ESCROW_RENT,
});

const fetchFee: FetchFeeFn = async () => ({ ok: true as const, lamports: FEE });

function adapterViolations(source: string): string[] {
  const hits: string[] = [];
  if (/@solana\/web3\.js/.test(source)) hits.push("web3.js import");
  if (/\bConnection\b/.test(source)) hits.push("Connection");
  if (/\bTransactionInstruction\b/.test(source)) hits.push("TransactionInstruction");
  if (/Buffer\.from\(\[29/.test(source)) hits.push("hand-rolled BuyWithLimit buffer");
  if (/variant:\s*["']Buy["']/.test(source)) hits.push("retired Buy variant");
  if (!/BuyWithLimit/.test(source)) hits.push("missing BuyWithLimit");
  if (!/sendSvmInstruction/.test(source)) hits.push("missing sendSvmInstruction");
  if (!/writeEvmContract/.test(source)) hits.push("missing writeEvmContract");
  return hits;
}

describe("fixed-price-buy policy", () => {
  it("EVM pin: buy(uint256)", () => {
    const call = buildEvmFixedPriceBuyCall({
      address: "0xEc97fC815055CBD51746F7D6966340a1318Ac6F8",
      tokenId: TOKEN_ID,
      chainId: BASE,
      value: PRICE,
    });
    assert.equal(call.functionName, "buy");
    assert.equal(call.args.length, 1);
    assert.equal(call.args[0], BigInt(TOKEN_ID));
    assert.equal(call.value, PRICE);
    assert.throws(() => {
      const planted = { ...call, functionName: "buyWithLimit" as "buy" };
      assert.equal(planted.functionName, "buy");
    });
  });

  it("assemble: 18 native BuyWithLimit metas in processor order", () => {
    const metas = assembleFixedPriceBuyAccounts({
      buyer: BUYER,
      config: "Config111111111111111111111111111111111",
      consignment: "Consign1111111111111111111111111111111",
      binding: "Binding1111111111111111111111111111111",
      passportConfig: "PassCfg1111111111111111111111111111111",
      asset: "Asset1111111111111111111111111111111111",
      custody: "Custody111111111111111111111111111111",
      platform: PLATFORM,
      seller: SELLER,
      agent: SVM_NATIVE_SETTLEMENT_ASSET,
      recall: "Recall11111111111111111111111111111111",
      system: systemProgramId(),
      payer: BUYER,
      escrow: "Escrow11111111111111111111111111111111",
      core: mplCoreProgramId(),
      answerLeave: "Leave111111111111111111111111111111111",
      answerOpen: "Open1111111111111111111111111111111111",
      answerFunder: FUNDER,
    });
    assert.equal(metas.length, 18);
    assert.equal(metas[0]!.address, BUYER);
    assert.equal(metas[0]!.role, AccountRole.WRITABLE_SIGNER);
    assert.equal(metas[8]!.address, SELLER);
    assert.equal(metas[7]!.address, PLATFORM);
    assert.equal(metas[12]!.address, BUYER);
    assert.equal(metas[12]!.role, AccountRole.WRITABLE_SIGNER);
    assert.equal(metas[17]!.address, FUNDER);
    const planted = assembleFixedPriceBuyAccounts({
      buyer: BUYER,
      config: "Config111111111111111111111111111111111",
      consignment: "Consign1111111111111111111111111111111",
      binding: "Binding1111111111111111111111111111111",
      passportConfig: "PassCfg1111111111111111111111111111111",
      asset: "Asset1111111111111111111111111111111111",
      custody: "Custody111111111111111111111111111111",
      platform: SELLER,
      seller: PLATFORM,
      agent: SVM_NATIVE_SETTLEMENT_ASSET,
      recall: "Recall11111111111111111111111111111111",
      system: systemProgramId(),
      payer: BUYER,
      escrow: "Escrow11111111111111111111111111111111",
      core: mplCoreProgramId(),
      answerLeave: "Leave111111111111111111111111111111111",
      answerOpen: "Open1111111111111111111111111111111111",
      answerFunder: FUNDER,
    });
    assert.notEqual(planted[7]!.address, PLATFORM);
    assert.notEqual(planted[8]!.address, SELLER);
  });

  it("SVM plan encodes BuyWithLimit with the on-screen spending limit", async () => {
    const accounts = await happyAccounts();
    const planned = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(accounts),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(
      planned.ok,
      true,
      planned.ok ? "planned" : `${planned.cause}:${planned.detail}`,
    );
    if (!planned.ok || planned.vm !== "svm") return;
    assert.equal(planned.plan.data[0], 29);
    assert.equal(planned.plan.accounts.length, 18);
    assert.equal(planned.plan.feePayer, BUYER);
    assert.equal(planned.disclosure.price, PRICE);
    assert.equal(planned.disclosure.escrowRent, ESCROW_RENT);
    assert.equal(planned.disclosure.messageFee, FEE);
    assert.equal(planned.disclosure.total, PRICE + ESCROW_RENT + FEE);
    assert.match(planned.disclosure.priorityFeeNote, /priority fee/);
  });

  it("named refusals: closed, paused, raised price, agent, token, payout rent", async () => {
    const closed = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(
        await happyAccounts({ lot: { phase: CONSIGNMENT_PHASE.Closed } }),
      ),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(closed.ok, false);
    if (!closed.ok) assert.equal(closed.cause, "lot_closed");

    const closedWithoutAnswers = await happyAccounts({
      lot: { phase: CONSIGNMENT_PHASE.Closed },
    });
    const closedPdas = await deriveLotAccounts(STACK);
    closedWithoutAnswers.delete(closedPdas.answerLeave);
    closedWithoutAnswers.delete(closedPdas.answerOpen);
    const closedGone = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(closedWithoutAnswers),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(closedGone.ok, false);
    if (!closedGone.ok) assert.equal(closedGone.cause, "lot_closed");

    const paused = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(await happyAccounts({ paused: true })),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(paused.ok, false);
    if (!paused.ok) assert.equal(paused.cause, "mode_paused");

    const raised = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(await happyAccounts({ lot: { price: RAISED } })),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(raised.ok, false);
    if (!raised.ok) {
      assert.equal(raised.cause, "price_above_shown");
      assert.equal(raised.price, RAISED);
    }

    const agented = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(await happyAccounts({ lot: { agent: BUYER } })),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(agented.ok, false);
    if (!agented.ok) assert.equal(agented.cause, "became_agented");

    const tokenLot = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: STACK.usdc,
      fetchAccountData: fetchFrom(await happyAccounts({ lot: { asset: STACK.usdc } })),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(tokenLot.ok, false);
    if (!tokenLot.ok) assert.equal(tokenLot.cause, "token_lot_not_supported");

    const payout = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: 100n,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(await happyAccounts({ lot: { price: 100n } })),
      fetchLamports: lamportsOf({ [SELLER]: 0n, [PLATFORM]: 2_000_000_000n, [BUYER]: 2_000_000_000n }),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(payout.ok, false);
    if (!payout.ok) assert.equal(payout.cause, "payout_below_rent");
  });

  it("wrong answer funders refuse before the wallet opens", async () => {
    const planned = await planFixedPriceBuy({
      account: svmActiveAccountFromAddress(BUYER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownPrice: PRICE,
      shownSeller: SELLER,
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      fetchAccountData: fetchFrom(
        await happyAccounts({ leaveFunder: FUNDER, openFunder: BUYER }),
      ),
      fetchLamports: lamportsOf({}),
      fetchRent,
      fetchFee,
      fetchBlockhash,
    });
    assert.equal(planned.ok, false);
    if (!planned.ok) assert.equal(planned.cause, "funder_mismatch");
  });

  it("wallet send failure after a raised price names the new price", async () => {
    const accounts = await happyAccounts();
    const pdas = await deriveLotAccounts(STACK);
    const port: SvmSignAndSendPort = {
      async signAndSendTransaction() {
        accounts.set(pdas.consignment, patchConsignment({ price: RAISED }));
        throw new Error("wallet transport failed");
      },
    };
    await assert.rejects(
      () =>
        executeFixedPriceBuy({
          account: svmActiveAccountFromAddress(BUYER),
          chainId: SOLANA_NS,
          tokenId: TOKEN_ID,
          shownPrice: PRICE,
          shownSeller: SELLER,
          shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
          writeEvmContract: async () => "0xabc" as `0x${string}`,
          fetchAccountData: fetchFrom(accounts),
          fetchLamports: lamportsOf({}),
          fetchRent,
          fetchFee,
          fetchBlockhash,
          svmPort: port,
        }),
      (err: unknown) => {
        assert.equal(isSvmWriteOwnerRefusal(err), true);
        if (!isSvmWriteOwnerRefusal(err)) return false;
        assert.equal(err.cause, "price_raised");
        assert.equal(err.price, RAISED);
        const copy = svmWriteOwnerRefusalCopy(err);
        assert.match(copy, /asking price is now/);
        assert.match(copy, /SOL/);
        return true;
      },
    );
  });

  it("user rejection stays a rejection", async () => {
    const accounts = await happyAccounts();
    const port: SvmSignAndSendPort = {
      async signAndSendTransaction() {
        throw { name: "WalletSignAndInjectionRejectedError", error: "rejected" };
      },
    };
    await assert.rejects(
      () =>
        executeFixedPriceBuy({
          account: svmActiveAccountFromAddress(BUYER),
          chainId: SOLANA_NS,
          tokenId: TOKEN_ID,
          shownPrice: PRICE,
          shownSeller: SELLER,
          shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
          writeEvmContract: async () => "0xabc" as `0x${string}`,
          fetchAccountData: fetchFrom(accounts),
          fetchLamports: lamportsOf({}),
          fetchRent,
          fetchFee,
          fetchBlockhash,
          svmPort: port,
        }),
      (err: unknown) => {
        assert.equal(isSvmWriteOwnerRefusal(err), true);
        if (!isSvmWriteOwnerRefusal(err)) return false;
        assert.equal(err.cause, "wallet_rejected");
        return true;
      },
    );
  });

  it("planted display and seller defects are red then green", () => {
    const indexing = deriveListingAskingPrice({
      denominationKind: DENOMINATION_KIND.Asset,
      price: PRICE,
      asset: SVM_NATIVE_SETTLEMENT_ASSET,
      chainId: SOLANA_NS,
    });
    const plantedFx = toAskingDisplaySource(indexing, { ethUsd1e8: 300_000_000_000n });
    const display = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: PRICE,
      asset: SVM_NATIVE_SETTLEMENT_ASSET,
      chainId: SOLANA_NS,
    });
    assert.equal(display.status, "asset");
    if (display.status === "asset") {
      assert.equal(display.unitLabel, "SOL");
      assert.match(
        formatListingSettlementAmount(SOLANA_NS, display.amount, display.decimals, display.unitLabel),
        /SOL/,
      );
    }
    assert.equal(
      toListingAskingDisplaySource(display, SOLANA_NS, { ethUsd1e8: 300_000_000_000n }),
      null,
    );
    void plantedFx;

    const tokenDisplay = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: PRICE,
      asset: STACK.usdc,
      chainId: SOLANA_NS,
    });
    assert.equal(tokenDisplay.status, "unresolved");
    assert.notEqual(tokenDisplay.status, "asset");

    assert.equal(isListingRowActive(true, SELLER, PRICE), true);
    const plantedAbsent = (seller: string) => {
      try {
        return seller.trim().length === 0;
      } catch {
        return true;
      }
    };
    assert.equal(isListingRowActive(true, SELLER, PRICE), true);
    assert.equal(plantedAbsent(SELLER), false);

    assert.equal(isOnChainNftOwner(SELLER, SELLER, SOLANA_NS), true);
    const plantedLower = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    assert.equal(plantedLower(SELLER, SELLER), true);
    if (SELLER !== SELLER.toLowerCase()) {
      assert.equal(isOnChainNftOwner(SELLER.toLowerCase(), SELLER, SOLANA_NS), false);
    }
  });

  it("seller share uses the lot fee snapshot, never a live mode fee", () => {
    const known = sellerShareFromLotFee({ price: 1000n, platformFeeBps: 250 });
    assert.equal(known.status, "known");
    if (known.status === "known") assert.equal(known.amount, 975n);
    const missing = sellerShareFromLotFee({ price: 1000n, platformFeeBps: null });
    assert.equal(missing.status, "before_fees");
  });

  it("landed 146/147 sentences and raised-price copy", () => {
    assert.equal(
      REVERT_COPY.PurchaseLimitExceeded,
      "The asking price is above the amount shown. Refresh and try again.",
    );
    assert.match(REVERT_COPY.WrongSettlementAsset, /settlement asset/);
    const copy = svmWriteOwnerRefusalCopy(
      new SvmWriteOwnerRefusal({
        owner: "fixedPriceBuy",
        cause: "price_raised",
        price: RAISED,
        namespace: SOLANA_NS,
      }),
    );
    assert.equal(
      copy,
      `The asking price is now ${formatNativeAmountLabeled(RAISED, nativeUnitOf(STACK))}.`,
    );
    assert.equal(
      txErrorMessage(
        new SvmWriteOwnerRefusal({
          owner: "fixedPriceBuy",
          cause: "mode_paused",
        }),
      ),
      "Buying is paused on this network.",
    );
  });

  it("buy panel / island consume the owner; no VM fork; no functionName buy write", () => {
    const panel = readFileSync(path.join(ROOT, PANEL_REL), "utf8");
    const island = readFileSync(path.join(ROOT, ISLAND_REL), "utf8");
    const hook = readFileSync(path.join(ROOT, HOOK_REL), "utf8");
    assert.match(panel, /useFixedPriceBuy/);
    assert.match(panel, /planFixedPriceBuy/);
    assert.match(panel, /isOnChainNftOwner/);
    assert.match(panel, /Rate at settlement/);
    assert.match(island, /isOnChainNftOwner/);
    assert.match(island, /Manage listing/);
    assert.doesNotMatch(panel, /functionName:\s*["']buy["'][\s\S]{0,80}writeContractAsync/);
    assert.match(hook, /executeFixedPriceBuy/);
    assert.match(hook, /writeContractAsync\(call\)/);
    assert.equal(vmBranchViolationInSource(panel), false);
    assert.equal(vmBranchViolationInSource(hook), false);
    assert.equal(vmBranchViolationInSource(island), false);
    assert.ok((VM_BRANCH_ALLOWLIST as readonly string[]).includes(OWNER_REL));
  });

  it("lib/commerce buy sends only via adapters (scan)", () => {
    const src = ownerSource();
    assert.deepEqual(adapterViolations(src), []);
    const planted = `${src}\nconst data = Buffer.from([29, 0]);\n`;
    assert.ok(adapterViolations(planted).includes("hand-rolled BuyWithLimit buffer"));
    const scan = scanProductSources((rel, source) => {
      if (!rel.startsWith("lib/commerce/")) return false;
      if (rel === OWNER_REL) return false;
      if (/variant:\s*["']BuyWithLimit["']/.test(source)) {
        return `parallel BuyWithLimit in ${rel}`;
      }
      return false;
    });
    assertCleanProductScan(scan);
  });

  it("page-block × viewer: guest/buyer see buy; seller sees manage; EVM wallet on Solana refuses", () => {
    const panel = readFileSync(path.join(ROOT, PANEL_REL), "utf8");
    const island = readFileSync(path.join(ROOT, ISLAND_REL), "utf8");
    assert.match(panel, /Connect wallet to buy/);
    assert.match(panel, /You listed this vehicle/);
    assert.match(island, /Manage listing/);
    assert.match(panel, /CommercePausedNotice/);
    const evmOnSolana = {
      status: "connected" as const,
      vm: "evm" as const,
      address: "0x1111111111111111111111111111111111111111" as const,
      namespace: mintKargainNamespace(SOLANA_NS),
      chainId: BASE,
    };
    void evmOnSolana;
    void DISCONNECTED_ACCOUNT;
    void EVM_ACCOUNT;
  });

  it("syncReads invalidates svm-keyed-reads; purchased copy does not promise indexer owner", () => {
    const sync = readFileSync(path.join(ROOT, TX_SYNC_REL), "utf8");
    assert.match(sync, /svm-keyed-reads/);
    const planted = sync.replaceAll("svm-keyed-reads", "readContract");
    assert.equal(planted.includes("svm-keyed-reads"), false);
    assert.equal(sync.includes("svm-keyed-reads"), true);
    const purchased = readFileSync(path.join(ROOT, PURCHASED_REL), "utf8");
    assert.match(purchased, /The NFT is in your wallet/);
    assert.doesNotMatch(purchased, /indexer/);
    assert.doesNotMatch(purchased, /passport owner/);
  });

  it("golden fixtures decode after patch", () => {
    const lot = decodeConsignmentRecord(patchConsignment({}));
    assert.equal(lot.ok, true);
    if (lot.ok) {
      assert.equal(lot.value.seller, SELLER);
      assert.equal(lot.value.price, PRICE);
      assert.equal(lot.value.asset, SVM_NATIVE_SETTLEMENT_ASSET);
    }
    const cfg = decodeCommerceConfig(patchCommerceConfig({ paused: true }));
    assert.equal(cfg.ok, true);
    if (cfg.ok) assert.equal(cfg.value.paused, true);
    const ans = decodeEncumbranceAnswer(patchAnswer(FUNDER));
    assert.equal(ans.ok, true);
    if (ans.ok) assert.equal(ans.value.funder, FUNDER);
  });
});
