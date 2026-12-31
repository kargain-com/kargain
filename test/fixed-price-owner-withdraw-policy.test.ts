/**
 * S4 — FixedPrice owner-withdraw dual-VM owner:
 * EVM ownerWithdraw(uint256) pin; SVM OwnerWithdraw + 14 metas;
 * recorded funder; manage-page admission; adapter send door.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AccountRole } from "@solana/kit";

import { CONSIGNMENT_PHASE } from "@/lib/commerce/consignment";
import { SVM_NATIVE_SETTLEMENT_ASSET } from "@/lib/commerce/listing-settlement-display";
import {
  assembleFixedPriceOwnerWithdrawAccounts,
  buildEvmFixedPriceOwnerWithdrawCall,
  planFixedPriceOwnerWithdraw,
} from "@/lib/commerce/fixed-price-owner-withdraw";
import {
  commerceConfigLayout,
  consignmentRecordLayout,
  decodeConsignmentRecord,
  decodeEncumbranceAnswer,
  encodePassportConfigWithSources,
  encumbranceAnswerLayout,
  hexToBytes,
  passportConfigLayout,
} from "@/lib/svm/decode-account-state";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { mplCoreProgramId, systemProgramId } from "@/lib/svm/foreign-programs";
import { svmActiveAccountFromAddress } from "@/lib/web3/active-account";
import {
  commercialSvmNamespaceIds,
  requireSvmCommercialActive,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { svmPubkeyToBytes32 } from "@/lib/web3/protocol-address";
import { svmAccountData } from "@/lib/web3/svm-rpc";
import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";
import {
  vmBranchViolationInSource,
  VM_BRANCH_ALLOWLIST,
} from "./network-vm-component-policy.test.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_REL = "lib/commerce/fixed-price-owner-withdraw.ts";
const HOOK_REL = "hooks/use-fixed-price-owner-withdraw.ts";
const EDIT_REL = "components/marketplace/listing-edit-client.tsx";

const BASE = 84532;
const SOLANA_NS = commercialSvmNamespaceIds()[0]!;
const STACK = requireSvmCommercialActive(SOLANA_NS);
const TOKEN_ID = "42";
const SELLER = STACK.deployer;
const STRANGER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";
const FUNDER = STACK.forfeitRecipient;
const PRICE = 1_000_000_000n;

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
  phase?: number;
}): Uint8Array {
  const data = Uint8Array.from(hexToBytes(consignmentRecordLayout().goldenHex));
  data.set(pubkeyBytes(over.seller ?? SELLER), 40);
  data.set(pubkeyBytes(over.agent ?? SVM_NATIVE_SETTLEMENT_ASSET), 72);
  data.set(pubkeyBytes(over.asset ?? SVM_NATIVE_SETTLEMENT_ASSET), 104);
  if (over.kind != null) data[136] = over.kind;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  view.setBigUint64(182, PRICE, true);
  data[198] = over.phase ?? CONSIGNMENT_PHASE.Offered;
  return data;
}

function patchCommerceConfig(): Uint8Array {
  const data = Uint8Array.from(hexToBytes(commerceConfigLayout().goldenHex));
  data.set(pubkeyBytes(STACK.forfeitRecipient), 40);
  data[106] = 0;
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
    answerLeave: answerLeave.address,
    answerOpen: answerOpen.address,
  };
}

async function happyAccounts(over?: {
  lot?: Parameters<typeof patchConsignment>[0];
  leaveFunder?: string;
  openFunder?: string;
}): Promise<Map<string, Uint8Array>> {
  const pdas = await deriveLotAccounts(STACK);
  const map = new Map<string, Uint8Array>();
  map.set(pdas.passportConfig, passportConfigBytes(STACK));
  map.set(pdas.config, patchCommerceConfig());
  map.set(pdas.consignment, patchConsignment(over?.lot ?? {}));
  map.set(pdas.answerLeave, patchAnswer(over?.leaveFunder ?? FUNDER));
  map.set(pdas.answerOpen, patchAnswer(over?.openFunder ?? FUNDER));
  return map;
}

function fetchFrom(map: Map<string, Uint8Array>) {
  return async (account: string) => {
    const data = map.get(account);
    if (data == null) {
      return {
        ok: false as const,
        cause: "account_not_found" as const,
        detail: account,
      };
    }
    return {
      ok: true as const,
      value: svmAccountData(data, STACK.fixedPriceConsignment!),
    };
  };
}

function adapterViolations(source: string): string[] {
  const hits: string[] = [];
  if (/@solana\/web3\.js/.test(source)) hits.push("web3.js import");
  if (/\bConnection\b/.test(source)) hits.push("Connection");
  if (/\bTransactionInstruction\b/.test(source)) hits.push("TransactionInstruction");
  if (/Buffer\.from\(\[14/.test(source)) hits.push("hand-rolled OwnerWithdraw buffer");
  if (!/OwnerWithdraw/.test(source)) hits.push("missing OwnerWithdraw");
  if (!/sendSvmInstruction/.test(source)) hits.push("missing sendSvmInstruction");
  if (!/writeEvmContract/.test(source)) hits.push("missing writeEvmContract");
  return hits;
}

describe("fixed-price-owner-withdraw policy", () => {
  it("EVM pin: ownerWithdraw(uint256)", () => {
    const call = buildEvmFixedPriceOwnerWithdrawCall({
      address: "0xEc97fC815055CBD51746F7D6966340a1318Ac6F8",
      tokenId: TOKEN_ID,
      chainId: BASE,
    });
    assert.equal(call.functionName, "ownerWithdraw");
    assert.equal(call.args.length, 1);
    assert.equal(call.args[0], BigInt(TOKEN_ID));
    assert.throws(() => {
      const planted = { ...call, functionName: "withdraw" as "ownerWithdraw" };
      assert.equal(planted.functionName, "ownerWithdraw");
    });
  });

  it("assemble: 14 OwnerWithdraw metas; answer rent to the recorded funder", () => {
    const metas = assembleFixedPriceOwnerWithdrawAccounts({
      seller: SELLER,
      consignment: "Consign1111111111111111111111111111111",
      recall: "Recall11111111111111111111111111111111",
      binding: "Binding1111111111111111111111111111111",
      passportConfig: "PassCfg1111111111111111111111111111111",
      asset: "Asset1111111111111111111111111111111111",
      custody: "Custody111111111111111111111111111111",
      recipient: SELLER,
      payer: SELLER,
      core: mplCoreProgramId(),
      system: systemProgramId(),
      answerLeave: "Leave111111111111111111111111111111111",
      answerOpen: "Open1111111111111111111111111111111111",
      answerFunder: FUNDER,
    });
    assert.equal(metas.length, 14);
    assert.equal(metas[0]!.address, SELLER);
    assert.equal(metas[0]!.role, AccountRole.READONLY_SIGNER);
    assert.equal(metas[8]!.address, SELLER);
    assert.equal(metas[8]!.role, AccountRole.WRITABLE_SIGNER);
    assert.equal(metas[13]!.address, FUNDER);
  });

  it("SVM plan encodes OwnerWithdraw and uses the recorded funder, not the seller", async () => {
    const planned = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(await happyAccounts()),
    });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    if (!planned.ok || planned.vm !== "svm") return;
    assert.equal(planned.plan.data[0], 14);
    assert.equal(planned.plan.accounts.length, 14);
    assert.equal(planned.plan.accounts[13]!.address, FUNDER);
    assert.notEqual(planned.plan.accounts[13]!.address, SELLER);
  });

  it("named refusals: closed lot, stranger, mismatched funders", async () => {
    const closed = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(
        await happyAccounts({ lot: { phase: CONSIGNMENT_PHASE.Closed } }),
      ),
    });
    assert.equal(closed.ok, false);
    if (!closed.ok) assert.equal(closed.cause, "lot_closed");

    const closedWithoutAnswers = await happyAccounts({
      lot: { phase: CONSIGNMENT_PHASE.Closed },
    });
    const closedPdas = await deriveLotAccounts(STACK);
    closedWithoutAnswers.delete(closedPdas.answerLeave);
    closedWithoutAnswers.delete(closedPdas.answerOpen);
    const closedGone = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(closedWithoutAnswers),
    });
    assert.equal(closedGone.ok, false);
    if (!closedGone.ok) assert.equal(closedGone.cause, "lot_closed");

    const stranger = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(STRANGER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(await happyAccounts()),
    });
    assert.equal(stranger.ok, false);
    if (!stranger.ok) assert.equal(stranger.cause, "not_seller");

    const funders = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(
        await happyAccounts({ leaveFunder: FUNDER, openFunder: STRANGER }),
      ),
    });
    assert.equal(funders.ok, false);
    if (!funders.ok) assert.equal(funders.cause, "funder_mismatch");

    const agented = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(
        await happyAccounts({ lot: { agent: STRANGER } }),
      ),
    });
    assert.equal(agented.ok, false);
    if (!agented.ok) assert.equal(agented.cause, "agent_lot_not_supported");

    const tokenLot = await planFixedPriceOwnerWithdraw({
      account: svmActiveAccountFromAddress(SELLER),
      chainId: SOLANA_NS,
      tokenId: TOKEN_ID,
      shownSeller: SELLER,
      fetchAccountData: fetchFrom(
        await happyAccounts({ lot: { asset: STACK.usdc } }),
      ),
    });
    assert.equal(tokenLot.ok, true, JSON.stringify(tokenLot));
  });

  it("manage page admits delist via the withdraw owner; price and note stay named refusals", () => {
    const edit = readFileSync(path.join(ROOT, EDIT_REL), "utf8");
    const hook = readFileSync(path.join(ROOT, HOOK_REL), "utf8");
    assert.match(edit, /useFixedPriceOwnerWithdraw/);
    assert.match(edit, /fixed_price_owner_withdraw/);
    assert.match(edit, /fixedPriceOwnerWithdraw/);
    assert.doesNotMatch(
      edit,
      /evmListingPath[\s\S]{0,80}Delist/,
    );
    assert.match(edit, /PRICE_CHANGE_SVM_REFUSAL/);
    assert.match(edit, /SETTLEMENT_NOTE_SVM_REFUSAL/);
    assert.match(hook, /executeFixedPriceOwnerWithdraw/);
    assert.match(hook, /writeContractAsync\(call\)/);
    assert.equal(vmBranchViolationInSource(edit), false);
    assert.equal(vmBranchViolationInSource(hook), false);
    assert.ok((VM_BRANCH_ALLOWLIST as readonly string[]).includes(OWNER_REL));
  });

  it("lib/commerce withdraw sends only via adapters (scan)", () => {
    const src = ownerSource();
    assert.deepEqual(adapterViolations(src), []);
    const planted = `${src}\nconst data = Buffer.from([14, 0]);\n`;
    assert.ok(adapterViolations(planted).includes("hand-rolled OwnerWithdraw buffer"));
    const scan = scanProductSources((rel, source) => {
      if (!rel.startsWith("lib/commerce/")) return false;
      if (rel === OWNER_REL) return false;
      if (/variant:\s*["']OwnerWithdraw["']/.test(source)) {
        return `parallel OwnerWithdraw in ${rel}`;
      }
      return false;
    });
    assertCleanProductScan(scan);
  });

  it("golden fixtures decode after patch", () => {
    const lot = decodeConsignmentRecord(patchConsignment({}));
    assert.equal(lot.ok, true);
    if (lot.ok) assert.equal(lot.value.seller, SELLER);
    const ans = decodeEncumbranceAnswer(patchAnswer(FUNDER));
    assert.equal(ans.ok, true);
    if (ans.ok) assert.equal(ans.value.funder, FUNDER);
  });
});
