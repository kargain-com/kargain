/**
 * LIVE proof: product FixedPrice open → withdraw, open → buy, and a second
 * open → buy of the same passport through the dual-VM owners and
 * `sendSvmInstruction`. Stand does not rebuild the product transaction.
 *
 * Requires local validator and a prior FixedPrice bind / encumbrance registry
 * (run after {@link runLiveFixedPrice}).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { getBase58Encoder } from "@solana/kit";

import { DENOMINATION_KIND, ZERO_CURRENCY_CODE } from "../../lib/commerce/denomination.ts";
import { ZERO_ADDRESS } from "../../lib/commerce/consignment.ts";
import { executeFixedPriceBuy, planFixedPriceBuy } from "../../lib/commerce/fixed-price-buy.ts";
import { executeFixedPriceOwnerWithdraw } from "../../lib/commerce/fixed-price-owner-withdraw.ts";
import { executeOpenFixedPriceConsignment } from "../../lib/commerce/open-fixed-price-consignment.ts";
import { SVM_NATIVE_SETTLEMENT_ASSET } from "../../lib/commerce/listing-settlement-display.ts";
import { decodeCommerceConfig, decodeConsignmentRecord } from "../../lib/svm/decode-account-state.ts";
import { deriveSvmPdaForProgram } from "../../lib/svm/derive-pda.ts";
import { tokenIdFromBytes32 } from "../../lib/svm/event-payload-decode.ts";
import { RPC_MAX_SUPPORTED_TRANSACTION_VERSION } from "../../lib/svm/rpc-max-supported-transaction-version.ts";
import { svmActiveAccountFromAddress } from "../../lib/web3/active-account.ts";
import { COMMERCIAL_ACTIVE } from "../../lib/web3/commercial-active.ts";
import type {
  CommercialRegistry,
  SvmCommercialActiveStack,
} from "../../lib/web3/commercial-active.ts";
import { createSvmTxConfirmPort } from "../../lib/web3/svm-tx-confirm.ts";
import { mintWalletStandardChain } from "../../lib/web3/wallet-standard-chain.ts";
import { sendSvmInstruction } from "../../lib/web3/svm-write-adapter.ts";
import type { SvmSignAndSendPort } from "../../lib/web3/svm-write-adapter.ts";
import { isSvmWriteOwnerRefusal } from "../../lib/web3/svm-write-owner-refusal.ts";
import {
  isSvmWriteSubmission,
  type SvmWriteSubmission,
  type WriteSubmission,
} from "../../lib/web3/write-outcome.ts";
import {
  withStandArtifactBindings,
  type StandArtifactBindings,
} from "./stand-artifact-bindings.ts";
import {
  airdrop,
  addTransferDelegateToCustody,
  coreOwner,
  hasTransferDelegateAddress,
  ENCUMBRANCE_SEED_PREFIX,
  encU64,
  ensurePassportCommerceStack,
  FP_IX,
  loadDeployProgramId,
  mintPassportAsset,
  pda,
  RPC_DEFAULT,
  SEED,
  sendAndConfirmTransaction,
  ix,
  type Conn,
  type Kp,
} from "./stand-passport-commerce.ts";

const require = createRequire(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../lab/package.json"),
);
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  VersionedMessage,
  VersionedTransaction,
} = require("@solana/web3.js") as typeof import("@solana/web3.js");

const NS = 2_000_040_168;
const CHAIN = "solana:devnet";
const PRICE = 1_000_000_000n;
const RAISED = 2_000_000_000n;
const COMPUTE_CEILING = 200_000;
const BUY_EXTRA_TRIES = 42;
const WITHDRAW_EXTRA_TRIES = 25;
const TRY_CU = 1_500;

export type LiveProductFixedPriceProof = {
  artifacts: StandArtifactBindings;
  withdraw: {
    coreOwner: string;
    sellerLamports: bigint;
    funderLamports: bigint;
    computeUnits: bigint;
    bytes: bigint;
  };
  buy: {
    coreOwner: string;
    buyerDelta: bigint;
    disclosureTotal: bigint;
    computeUnits: bigint;
    bytes: bigint;
  };
  secondBuy: {
    coreOwner: string;
    escrowLamportsBefore: bigint;
    escrowRent: bigint;
    computeUnits: bigint;
    bytes: bigint;
  };
  closedBuy: {
    phase: number;
    coreOwner: string;
  };
  raisedPrice: {
    lotPrice: bigint;
    coreOwner: string;
  };
  raisedAfterSign: {
    custom: number;
    lotPrice: bigint;
    coreOwner: string;
  };
};

function standRegistry(
  passportProgram: string,
  fixedPriceProgram: string,
): CommercialRegistry {
  const live = COMMERCIAL_ACTIVE[NS];
  assert.ok(live && live.vm === "svm");
  return {
    ...COMMERCIAL_ACTIVE,
    [NS]: {
      ...live,
      karPassport: passportProgram,
      fixedPriceConsignment: fixedPriceProgram,
      walletStandardChain: mintWalletStandardChain(CHAIN),
    },
  };
}

function createStandSignAndSendPort(opts: {
  owner: Kp;
  connection: Conn;
  expectedChain: string;
  skipPreflight: boolean;
}): SvmSignAndSendPort {
  return {
    async signAndSendTransaction({ transaction, chain }) {
      if (chain !== opts.expectedChain) {
        throw new Error(
          `wrong_wallet_standard_chain: expected ${opts.expectedChain}, received ${chain}`,
        );
      }
      const tx = VersionedTransaction.deserialize(Buffer.from(transaction));
      tx.sign([opts.owner]);
      const signature = await opts.connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: opts.skipPreflight,
        preflightCommitment: "confirmed",
      });
      return new Uint8Array(getBase58Encoder().encode(signature));
    },
  };
}

async function fetchAccountData(conn: Conn, account: string) {
  const info = await conn.getAccountInfo(new PublicKey(account), "confirmed");
  if (info == null) {
    return {
      ok: false as const,
      cause: "account_not_found" as const,
      detail: account,
    };
  }
  const data = new Uint8Array(info.data);
  const owner = info.owner.toBase58();
  return {
    ok: true as const,
    value: { data, owner },
  };
}

async function fetchBlockhash(conn: Conn) {
  const latest = await conn.getLatestBlockhash("confirmed");
  return {
    ok: true as const,
    value: {
      blockhash: latest.blockhash,
      lastValidBlockHeight: BigInt(latest.lastValidBlockHeight),
    },
  };
}

async function fetchLamports(conn: Conn, account: string) {
  const lamports = await conn.getBalance(new PublicKey(account), "confirmed");
  return { ok: true as const, lamports: BigInt(lamports) };
}

async function fetchRent(conn: Conn, space: number) {
  const lamports = await conn.getMinimumBalanceForRentExemption(space);
  return { ok: true as const, lamports: BigInt(lamports) };
}

async function fetchFee(conn: Conn, messageBase64: string) {
  const message = VersionedMessage.deserialize(Buffer.from(messageBase64, "base64"));
  const parsed = await conn.getFeeForMessage(message, "confirmed");
  if (parsed.value == null) {
    const cause = "malformed_response" as const;
    const detail = "fee missing";
    return { ok: false as const, cause, detail };
  }
  return { ok: true as const, lamports: BigInt(parsed.value) };
}

function productConfirmPort(conn: Conn, stack: SvmCommercialActiveStack) {
  return createSvmTxConfirmPort({
    stack,
    getSignatureStatuses: async (signatures) => {
      const { value } = await conn.getSignatureStatuses(signatures, {
        searchTransactionHistory: true,
      });
      return value;
    },
    getBlockHeight: async () => BigInt(await conn.getBlockHeight("confirmed")),
    getTransactionLogMessages: async (signature) => {
      const tx = await conn.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
      });
      return tx?.meta?.logMessages ?? null;
    },
    timeoutMs: 30_000,
  });
}

async function confirmSubmission(
  conn: Conn,
  stack: SvmCommercialActiveStack,
  submission: WriteSubmission,
): Promise<SvmWriteSubmission> {
  assert.equal(isSvmWriteSubmission(submission), true, "product send must be SVM");
  if (!isSvmWriteSubmission(submission)) {
    throw new Error("expected SVM submission");
  }
  const outcome = await productConfirmPort(conn, stack).confirmSubmission(submission);
  assert.equal(
    outcome.kind,
    "landed_ok",
    JSON.stringify(outcome, (_, value) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  );
  return submission;
}

async function measureTx(conn: Conn, signature: string) {
  const tx = await conn.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
  });
  assert.ok(tx, `missing tx ${signature}`);
  const computeUnits = BigInt(tx!.meta?.computeUnitsConsumed ?? 0);
  const bytes = BigInt(tx!.transaction.message.serialize().length);
  return { computeUnits, bytes };
}

function assertComputeHeadroom(label: string, cu: bigint, extraTries: number) {
  const projected = Number(cu) + extraTries * TRY_CU;
  assert.ok(
    projected <= COMPUTE_CEILING,
    `${label} CU ${cu} + ${extraTries}×${TRY_CU} = ${projected} exceeds ${COMPUTE_CEILING}`,
  );
}

async function ensureTransferDelegate(
  conn: Conn,
  owner: Kp,
  asset: InstanceType<typeof PublicKey>,
  custody: InstanceType<typeof PublicKey>,
) {
  const info = await conn.getAccountInfo(asset, "confirmed");
  assert.ok(info, "asset missing");
  if (hasTransferDelegateAddress(info!.data as Buffer, custody)) return;
  await addTransferDelegateToCustody(conn, owner, owner, asset, custody);
}

async function coreOwnerOf(conn: Conn, asset: InstanceType<typeof PublicKey>) {
  const info = await conn.getAccountInfo(asset, "confirmed");
  assert.ok(info, "asset missing");
  return coreOwner(info!.data as Buffer).toBase58();
}

async function lotOf(
  conn: Conn,
  consign: InstanceType<typeof PublicKey>,
) {
  const info = await conn.getAccountInfo(consign, "confirmed");
  assert.ok(info, "consignment missing");
  const decoded = decodeConsignmentRecord(new Uint8Array(info!.data));
  assert.equal(
    decoded.ok,
    true,
    decoded.ok ? "lot decode" : `${decoded.cause}:${decoded.detail}`,
  );
  if (!decoded.ok) throw new Error("lot decode failed");
  return decoded.value;
}

export async function runLiveProductFixedPrice(): Promise<LiveProductFixedPriceProof> {
  const conn = new Connection(RPC_DEFAULT, "confirmed");
  const passportStack = await ensurePassportCommerceStack(conn);
  const programId = loadDeployProgramId("kar_fixed_price");
  const [configPda] = pda(programId, [SEED.consignConfig]);
  const configInfo = await conn.getAccountInfo(configPda, "confirmed");
  assert.ok(configInfo, "FixedPrice config missing — runLiveFixedPrice must run first");
  const configDecoded = decodeCommerceConfig(new Uint8Array(configInfo!.data));
  assert.equal(
    configDecoded.ok,
    true,
    configDecoded.ok ? "config decode" : `${configDecoded.cause}:${configDecoded.detail}`,
  );
  if (!configDecoded.ok) throw new Error("config decode failed");
  assert.equal(configDecoded.value.paused, false, "FixedPrice must be unpaused");

  const registry = standRegistry(
    passportStack.passportProgram.toBase58(),
    programId.toBase58(),
  );
  const svmStack = registry[NS];
  assert.ok(svmStack && svmStack.vm === "svm");
  if (!svmStack || svmStack.vm !== "svm") throw new Error("stand registry");

  const seller = Keypair.generate();
  const buyer = Keypair.generate();
  const secondBuyer = Keypair.generate();
  await airdrop(conn, seller, 8);
  await airdrop(conn, buyer, 8);
  await airdrop(conn, secondBuyer, 8);

  const minted = await mintPassportAsset(
    conn,
    passportStack,
    seller,
    seller.publicKey,
    "ar://product-fp-stand",
  );
  const tokenId = tokenIdFromBytes32(new Uint8Array(minted.tokenId));
  const [custodyPda] = pda(programId, [SEED.custody]);
  const [consignPda] = pda(programId, [SEED.consignment, minted.tokenId]);
  const [escrowPda] = pda(programId, [SEED.escrow, minted.tokenId]);
  await ensureTransferDelegate(conn, seller, minted.asset, custodyPda);

  const fetchAccount = (account: string) => fetchAccountData(conn, account);
  const blockhash = () => fetchBlockhash(conn);
  const lamports = (account: string) => fetchLamports(conn, account);
  const rent = (space: number) => fetchRent(conn, space);
  const fee = (message: string) => fetchFee(conn, message);

  const sellerAccount = svmActiveAccountFromAddress(seller.publicKey.toBase58());
  const buyerAccount = svmActiveAccountFromAddress(buyer.publicKey.toBase58());
  const secondBuyerAccount = svmActiveAccountFromAddress(
    secondBuyer.publicKey.toBase58(),
  );

  const openLot = async (owner: Kp) => {
    const sent = await executeOpenFixedPriceConsignment({
      account: svmActiveAccountFromAddress(owner.publicKey.toBase58()),
      chainId: NS,
      tokenId,
      denominationKind: DENOMINATION_KIND.Asset,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
      price: PRICE,
      writeEvmContract: async () => {
        throw new Error("EVM write is not used on the stand SVM path");
      },
      registry,
      encumbranceSeedPrefix: new Uint8Array(ENCUMBRANCE_SEED_PREFIX),
      fetchAccountData: fetchAccount,
      derivePda: deriveSvmPdaForProgram,
      svmPort: createStandSignAndSendPort({
        owner,
        connection: conn,
        expectedChain: CHAIN,
        skipPreflight: false,
      }),
      fetchBlockhash: blockhash,
    });
    return confirmSubmission(conn, svmStack, sent);
  };

  await openLot(seller);
  const afterOpenOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(afterOpenOwner, custodyPda.toBase58());

  const funderBefore = BigInt(
    await conn.getBalance(seller.publicKey, "confirmed"),
  );
  const sellerBeforeWithdraw = funderBefore;
  const withdrawSent = await executeFixedPriceOwnerWithdraw({
    account: sellerAccount,
    chainId: NS,
    tokenId,
    shownSeller: seller.publicKey.toBase58(),
    writeEvmContract: async () => {
      throw new Error("EVM write is not used on the stand SVM path");
    },
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    svmPort: createStandSignAndSendPort({
      owner: seller,
      connection: conn,
      expectedChain: CHAIN,
      skipPreflight: false,
    }),
    fetchBlockhash: blockhash,
  });
  const withdrawSub = await confirmSubmission(conn, svmStack, withdrawSent);
  const withdrawMeasure = await measureTx(conn, withdrawSub.signature);
  assertComputeHeadroom("OwnerWithdraw", withdrawMeasure.computeUnits, WITHDRAW_EXTRA_TRIES);
  const withdrawOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(withdrawOwner, seller.publicKey.toBase58());
  const sellerLamportsAfterWithdraw = BigInt(
    await conn.getBalance(seller.publicKey, "confirmed"),
  );
  const funderLamportsAfterWithdraw = sellerLamportsAfterWithdraw;
  void sellerBeforeWithdraw;

  await openLot(seller);

  const closedPlan = await planFixedPriceBuy({
    account: buyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: seller.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
  });
  assert.equal(
    closedPlan.ok,
    true,
    closedPlan.ok ? "closedPlan" : `${closedPlan.cause}:${closedPlan.detail}`,
  );

  await executeFixedPriceOwnerWithdraw({
    account: sellerAccount,
    chainId: NS,
    tokenId,
    shownSeller: seller.publicKey.toBase58(),
    writeEvmContract: async () => {
      throw new Error("EVM write is not used on the stand SVM path");
    },
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    svmPort: createStandSignAndSendPort({
      owner: seller,
      connection: conn,
      expectedChain: CHAIN,
      skipPreflight: false,
    }),
    fetchBlockhash: blockhash,
  }).then((sent) => confirmSubmission(conn, svmStack, sent));

  let closedCause: string | null = null;
  try {
    await executeFixedPriceBuy({
      account: buyerAccount,
      chainId: NS,
      tokenId,
      shownPrice: PRICE,
      shownSeller: seller.publicKey.toBase58(),
      shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
      writeEvmContract: async () => {
        throw new Error("EVM write is not used on the stand SVM path");
      },
      registry,
      fetchAccountData: fetchAccount,
      derivePda: deriveSvmPdaForProgram,
      fetchLamports: lamports,
      fetchRent: rent,
      fetchFee: fee,
      fetchBlockhash: blockhash,
      svmPort: createStandSignAndSendPort({
        owner: buyer,
        connection: conn,
        expectedChain: CHAIN,
        skipPreflight: false,
      }),
    });
  } catch (err) {
    assert.equal(isSvmWriteOwnerRefusal(err), true);
    if (isSvmWriteOwnerRefusal(err)) closedCause = err.cause;
  }
  assert.equal(closedCause, "lot_closed");
  const closedLot = await lotOf(conn, consignPda);
  const closedOwner = await coreOwnerOf(conn, minted.asset);

  await openLot(seller);

  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        programId,
        [
          { pubkey: seller.publicKey, isSigner: true, isWritable: false },
          { pubkey: consignPda, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([FP_IX.SetPrice]), minted.tokenId, encU64(RAISED)]),
      ),
    ),
    [seller],
  );
  const raisedLot = await lotOf(conn, consignPda);
  assert.equal(raisedLot.price, RAISED);
  const raisedOwner = await coreOwnerOf(conn, minted.asset);

  const raisedPlan = await planFixedPriceBuy({
    account: buyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: seller.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
  });
  assert.equal(raisedPlan.ok, false);
  if (!raisedPlan.ok) {
    assert.equal(raisedPlan.cause, "price_above_shown");
    assert.equal(raisedPlan.price, RAISED);
  }

  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        programId,
        [
          { pubkey: seller.publicKey, isSigner: true, isWritable: false },
          { pubkey: consignPda, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([FP_IX.SetPrice]), minted.tokenId, encU64(PRICE)]),
      ),
    ),
    [seller],
  );

  const honestPlan = await planFixedPriceBuy({
    account: buyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: seller.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
  });
  assert.equal(
    honestPlan.ok,
    true,
    honestPlan.ok ? "honestPlan" : `${honestPlan.cause}:${honestPlan.detail}`,
  );
  if (!honestPlan.ok || honestPlan.vm !== "svm") throw new Error("buy plan");

  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        programId,
        [
          { pubkey: seller.publicKey, isSigner: true, isWritable: false },
          { pubkey: consignPda, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([FP_IX.SetPrice]), minted.tokenId, encU64(RAISED)]),
      ),
    ),
    [seller],
  );

  const afterSign = await sendSvmInstruction({
    stack: svmStack,
    programId: honestPlan.plan.programId,
    data: honestPlan.plan.data,
    accounts: honestPlan.plan.accounts,
    feePayer: honestPlan.plan.feePayer,
    port: createStandSignAndSendPort({
      owner: buyer,
      connection: conn,
      expectedChain: CHAIN,
      skipPreflight: true,
    }),
    fetchBlockhash: blockhash,
  });
  assert.equal(
    afterSign.ok,
    true,
    JSON.stringify(afterSign, (_, value) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  );
  if (!afterSign.ok) throw new Error("after-sign send");
  const afterSignOutcome = await productConfirmPort(conn, svmStack).confirmSubmission(
    afterSign.submission,
  );
  assert.equal(afterSignOutcome.kind, "landed_with_error");
  if (afterSignOutcome.kind !== "landed_with_error") {
    throw new Error("expected landed_with_error");
  }
  const landed = afterSignOutcome.landed;
  assert.ok(landed, "landed error missing");
  if (landed == null || landed.kind === "native") {
    throw new Error("expected custom");
  }
  const raisedAfterSignCustom = landed.ordinal;
  assert.equal(raisedAfterSignCustom, 147);
  const raisedAfterSignLot = await lotOf(conn, consignPda);
  const raisedAfterSignOwner = await coreOwnerOf(conn, minted.asset);

  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        programId,
        [
          { pubkey: seller.publicKey, isSigner: true, isWritable: false },
          { pubkey: consignPda, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([FP_IX.SetPrice]), minted.tokenId, encU64(PRICE)]),
      ),
    ),
    [seller],
  );

  const buyPlan = await planFixedPriceBuy({
    account: buyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: seller.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
  });
  assert.equal(
    buyPlan.ok,
    true,
    buyPlan.ok ? "buyPlan" : `${buyPlan.cause}:${buyPlan.detail}`,
  );
  if (!buyPlan.ok || buyPlan.vm !== "svm") throw new Error("buy plan");
  const disclosureTotal = buyPlan.disclosure.total;
  const buyerBefore = BigInt(await conn.getBalance(buyer.publicKey, "confirmed"));
  const buySent = await executeFixedPriceBuy({
    account: buyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: seller.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    writeEvmContract: async () => {
      throw new Error("EVM write is not used on the stand SVM path");
    },
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
    svmPort: createStandSignAndSendPort({
      owner: buyer,
      connection: conn,
      expectedChain: CHAIN,
      skipPreflight: false,
    }),
  });
  const buySub = await confirmSubmission(conn, svmStack, buySent);
  const buyMeasure = await measureTx(conn, buySub.signature);
  assertComputeHeadroom("BuyWithLimit", buyMeasure.computeUnits, BUY_EXTRA_TRIES);
  const buyerAfter = BigInt(await conn.getBalance(buyer.publicKey, "confirmed"));
  const buyerDelta = buyerBefore - buyerAfter;
  assert.equal(buyerDelta, disclosureTotal);
  const buyOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(buyOwner, buyer.publicKey.toBase58());

  await openLot(buyer);
  const escrowBeforeSecond = await conn.getAccountInfo(escrowPda, "confirmed");
  const escrowLamportsBefore = BigInt(escrowBeforeSecond?.lamports ?? 0);
  assert.ok(escrowLamportsBefore > 0n, "escrow vault must already exist");

  const secondPlan = await planFixedPriceBuy({
    account: secondBuyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: buyer.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
  });
  assert.equal(
    secondPlan.ok,
    true,
    secondPlan.ok ? "secondPlan" : `${secondPlan.cause}:${secondPlan.detail}`,
  );
  if (!secondPlan.ok || secondPlan.vm !== "svm") throw new Error("second buy plan");
  const escrowRent = secondPlan.disclosure.escrowRent;
  assert.equal(escrowRent, 0n);

  const secondSent = await executeFixedPriceBuy({
    account: secondBuyerAccount,
    chainId: NS,
    tokenId,
    shownPrice: PRICE,
    shownSeller: buyer.publicKey.toBase58(),
    shownAsset: SVM_NATIVE_SETTLEMENT_ASSET,
    writeEvmContract: async () => {
      throw new Error("EVM write is not used on the stand SVM path");
    },
    registry,
    fetchAccountData: fetchAccount,
    derivePda: deriveSvmPdaForProgram,
    fetchLamports: lamports,
    fetchRent: rent,
    fetchFee: fee,
    fetchBlockhash: blockhash,
    svmPort: createStandSignAndSendPort({
      owner: secondBuyer,
      connection: conn,
      expectedChain: CHAIN,
      skipPreflight: false,
    }),
  });
  const secondSub = await confirmSubmission(conn, svmStack, secondSent);
  const secondMeasure = await measureTx(conn, secondSub.signature);
  assertComputeHeadroom("BuyWithLimit second", secondMeasure.computeUnits, BUY_EXTRA_TRIES);
  const secondOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(secondOwner, secondBuyer.publicKey.toBase58());

  return withStandArtifactBindings({
    withdraw: {
      coreOwner: withdrawOwner,
      sellerLamports: sellerLamportsAfterWithdraw,
      funderLamports: funderLamportsAfterWithdraw,
      computeUnits: withdrawMeasure.computeUnits,
      bytes: withdrawMeasure.bytes,
    },
    buy: {
      coreOwner: buyOwner,
      buyerDelta,
      disclosureTotal,
      computeUnits: buyMeasure.computeUnits,
      bytes: buyMeasure.bytes,
    },
    secondBuy: {
      coreOwner: secondOwner,
      escrowLamportsBefore,
      escrowRent,
      computeUnits: secondMeasure.computeUnits,
      bytes: secondMeasure.bytes,
    },
    closedBuy: {
      phase: closedLot.phase,
      coreOwner: closedOwner,
    },
    raisedPrice: {
      lotPrice: raisedLot.price,
      coreOwner: raisedOwner,
    },
    raisedAfterSign: {
      custom: raisedAfterSignCustom,
      lotPrice: raisedAfterSignLot.price,
      coreOwner: raisedAfterSignOwner,
    },
  });
}
