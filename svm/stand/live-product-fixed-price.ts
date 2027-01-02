/**
 * LIVE proof: product FixedPrice open → withdraw, open → buy, and a second
 * open → buy of the same passport through the dual-VM owners and
 * `sendSvmInstruction`. Stand does not rebuild the product transaction.
 *
 * Requires local validator, FixedPrice bind, and both encumbrance sources
 * (run after {@link runLiveFixedPrice} and {@link runLiveAscending}).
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
import { sellerShareFromLotFee } from "../../lib/commerce/listing-seller-share.ts";
import {
  decodeCommerceConfig,
  decodeConsignmentRecord,
  decodeEncumbranceAnswer,
  decodePassportConfig,
} from "../../lib/svm/decode-account-state.ts";
import { tokenIdToBytes32 } from "../../lib/svm/event-payload-decode.ts";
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
  answerPdas,
  assertAnswersClosed,
  assertAnswersOpen,
  coreOwner,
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
import {
  assertStandProjectedOwner,
  createStandProjectedOwnerLedger,
} from "./stand-projected-owner.ts";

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
    leaveLamportsBefore: bigint;
    openLamportsBefore: bigint;
    computeUnits: bigint;
    bytes: bigint;
  };
  open: {
    computeUnits: bigint;
    bytes: bigint;
  };
  buy: {
    coreOwner: string;
    buyerDelta: bigint;
    disclosureTotal: bigint;
    sellerLamports: bigint;
    platformLamports: bigint;
    funderLamports: bigint;
    escrowLamports: bigint;
    computeUnits: bigint;
    bytes: bigint;
  };
  secondBuy: {
    coreOwner: string;
    buyerDelta: bigint;
    sellerLamports: bigint;
    platformLamports: bigint;
    escrowLamportsBefore: bigint;
    escrowLamportsAfter: bigint;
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

const WIRE_BYTES_BY_SIGNATURE = new Map<string, bigint>();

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
      const wire = tx.serialize();
      const signature = await opts.connection.sendRawTransaction(wire, {
        skipPreflight: opts.skipPreflight,
        preflightCommitment: "confirmed",
      });
      WIRE_BYTES_BY_SIGNATURE.set(signature, BigInt(wire.length));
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
    value: { data, owner, lamports: BigInt(info.lamports) },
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
  const bytes = WIRE_BYTES_BY_SIGNATURE.get(signature);
  assert.ok(bytes != null, `missing wallet-received wire bytes for ${signature}`);
  return { computeUnits, bytes };
}

function assertComputeHeadroom(label: string, cu: bigint, extraTries: number) {
  const projected = Number(cu) + extraTries * TRY_CU;
  assert.ok(
    projected <= COMPUTE_CEILING,
    `${label} CU ${cu} + ${extraTries}×${TRY_CU} = ${projected} exceeds ${COMPUTE_CEILING}`,
  );
}

/** Worst extra find_program_address tries over passport ids 1..4000 for OpenDirect token PDAs. */
function worstOpenExtraTries(args: {
  passportProgram: InstanceType<typeof PublicKey>;
  fixedPriceProgram: InstanceType<typeof PublicKey>;
  sources: readonly { programId: string; seedPrefixBytes: Uint8Array }[];
}): number {
  const fpSource = args.sources.find(
    (source) => source.programId === args.fixedPriceProgram.toBase58(),
  );
  assert.ok(fpSource, "FixedPrice must be a registered encumbrance source");
  let worst = 0;
  for (let id = 1; id <= 4000; id++) {
    const token = Buffer.from(tokenIdToBytes32(String(id)));
    let extra = 0;
    extra += 255 - pda(args.passportProgram, [SEED.asset, token])[1];
    extra += 255 - pda(args.passportProgram, [SEED.challenge, token])[1];
    extra += 255 - pda(args.fixedPriceProgram, [SEED.consignment, token])[1];
    for (const source of args.sources) {
      extra +=
        255 -
        pda(new PublicKey(source.programId), [
          Buffer.from(source.seedPrefixBytes),
          token,
          Buffer.from([1]),
        ])[1];
    }
    extra +=
      255 -
      pda(args.fixedPriceProgram, [
        Buffer.from(fpSource!.seedPrefixBytes),
        token,
        Buffer.from([0]),
      ])[1];
    extra +=
      255 -
      pda(args.fixedPriceProgram, [
        Buffer.from(fpSource!.seedPrefixBytes),
        token,
        Buffer.from([1]),
      ])[1];
    if (extra > worst) worst = extra;
  }
  return worst;
}

async function coreOwnerOf(conn: Conn, asset: InstanceType<typeof PublicKey>) {
  const info = await conn.getAccountInfo(asset, "confirmed");
  assert.ok(info, "asset missing");
  return coreOwner(info!.data as Buffer).toBase58();
}

async function balanceOf(conn: Conn, account: InstanceType<typeof PublicKey>) {
  const lamports = BigInt(await conn.getBalance(account, "confirmed"));
  return lamports;
}

async function accountLamports(
  conn: Conn,
  account: InstanceType<typeof PublicKey>,
) {
  const info = await conn.getAccountInfo(account, "confirmed");
  const lamports = BigInt(info?.lamports ?? 0);
  return lamports;
}

async function answerFunderOf(
  conn: Conn,
  leave: InstanceType<typeof PublicKey>,
) {
  const info = await conn.getAccountInfo(leave, "confirmed");
  assert.ok(info, "leave answer missing");
  const decoded = decodeEncumbranceAnswer(new Uint8Array(info!.data));
  assert.equal(
    decoded.ok,
    true,
    decoded.ok ? "answer decode" : `${decoded.cause}:${decoded.detail}`,
  );
  if (!decoded.ok) throw new Error("answer decode failed");
  const funder = decoded.value.funder;
  return funder;
}

function lotSplit(price: bigint, platformFeeBps: number) {
  const share = sellerShareFromLotFee({ price, platformFeeBps });
  assert.equal(share.status, "known");
  if (share.status !== "known") throw new Error("lot fee missing");
  const sellerShare = share.amount;
  const platformShare = price - sellerShare;
  return { sellerShare, platformShare };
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
  const projected = createStandProjectedOwnerLedger(conn);
  const tokenId = tokenIdFromBytes32(new Uint8Array(minted.tokenId));
  const [custodyPda] = pda(programId, [SEED.custody]);
  const [consignPda] = pda(programId, [SEED.consignment, minted.tokenId]);
  const [escrowPda] = pda(programId, [SEED.escrow, minted.tokenId]);

  const passportConfigInfo = await conn.getAccountInfo(
    passportStack.passportConfig,
    "confirmed",
  );
  assert.ok(passportConfigInfo, "PassportConfig missing");
  const passportDecoded = decodePassportConfig(
    new Uint8Array(passportConfigInfo!.data),
  );
  assert.equal(
    passportDecoded.ok,
    true,
    passportDecoded.ok
      ? "passport config decode"
      : `${passportDecoded.cause}:${passportDecoded.detail}`,
  );
  if (!passportDecoded.ok) throw new Error("passport config decode failed");
  assert.ok(
    passportDecoded.value.encumbranceSources.length >= 2,
    "product proof requires both encumbrance sources",
  );
  const openExtraTries = worstOpenExtraTries({
    passportProgram: passportStack.passportProgram,
    fixedPriceProgram: programId,
    sources: passportDecoded.value.encumbranceSources,
  });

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

  const answers = answerPdas(programId, minted.tokenId);
  const platformPk = new PublicKey(configDecoded.value.platformRecipient);

  const firstOpen = await openLot(seller);
  const openMeasure = await measureTx(conn, firstOpen.signature);
  assertComputeHeadroom("OpenDirect", openMeasure.computeUnits, openExtraTries);
  const afterOpenOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(afterOpenOwner, custodyPda.toBase58());
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: seller.publicKey.toBase58(),
    label: "after first product open",
  });
  await assertAnswersOpen(
    conn,
    answers.leave,
    answers.open,
    programId,
    "after first product open",
  );
  const withdrawFunderB58 = await answerFunderOf(conn, answers.leave);
  const withdrawFunderPk = new PublicKey(withdrawFunderB58);
  const sellerBeforeWithdraw = await balanceOf(conn, seller.publicKey);
  const funderBeforeWithdraw = await balanceOf(conn, withdrawFunderPk);
  const leaveLamportsBefore = await accountLamports(conn, answers.leave);
  const openLamportsBefore = await accountLamports(conn, answers.open);
  assert.ok(leaveLamportsBefore > 0n, "leave answer holds rent");
  assert.ok(openLamportsBefore > 0n, "open answer holds rent");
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
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: seller.publicKey.toBase58(),
    label: "after product withdraw",
  });
  await assertAnswersClosed(
    conn,
    answers.leave,
    answers.open,
    "after product withdraw",
  );
  const sellerLamportsAfterWithdraw = await balanceOf(conn, seller.publicKey);
  const funderLamportsAfterWithdraw = await balanceOf(conn, withdrawFunderPk);
  if (withdrawFunderPk.equals(seller.publicKey)) {
    assert.ok(
      funderLamportsAfterWithdraw > funderBeforeWithdraw,
      "seller-funder receives answer rent net of the withdraw fee",
    );
  } else {
    assert.ok(
      funderLamportsAfterWithdraw > funderBeforeWithdraw,
      "recorded funder receives answer rent",
    );
    assert.ok(
      sellerLamportsAfterWithdraw < sellerBeforeWithdraw,
      "seller pays the withdraw fee",
    );
  }

  await openLot(seller);
  const afterReopenOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(afterReopenOwner, custodyPda.toBase58());
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: seller.publicKey.toBase58(),
    label: "after product reopen",
  });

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
  const buyLot = await lotOf(conn, consignPda);
  const buySplit = lotSplit(buyLot.price, buyLot.platformFeeBps);
  await assertAnswersOpen(
    conn,
    answers.leave,
    answers.open,
    programId,
    "before product buy",
  );
  const buyFunderB58 = await answerFunderOf(conn, answers.leave);
  const buyFunderPk = new PublicKey(buyFunderB58);
  const buyerBefore = await balanceOf(conn, buyer.publicKey);
  const sellerBeforeBuy = await balanceOf(conn, seller.publicKey);
  const platformBeforeBuy = await balanceOf(conn, platformPk);
  const funderBeforeBuy = await balanceOf(conn, buyFunderPk);
  const buyLeaveRent = await accountLamports(conn, answers.leave);
  const buyOpenRent = await accountLamports(conn, answers.open);
  const buyAnswerRent = buyLeaveRent + buyOpenRent;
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
  const buyerAfter = await balanceOf(conn, buyer.publicKey);
  const buyerDelta = buyerBefore - buyerAfter;
  assert.equal(buyerDelta, disclosureTotal);
  const buyOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(buyOwner, buyer.publicKey.toBase58());
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: buyer.publicKey.toBase58(),
    label: "after product buy",
  });
  const sellerLamportsAfterBuy = await balanceOf(conn, seller.publicKey);
  const platformLamportsAfterBuy = await balanceOf(conn, platformPk);
  const funderLamportsAfterBuy = await balanceOf(conn, buyFunderPk);
  const escrowLamportsAfterBuy = await accountLamports(conn, escrowPda);
  const sellerBuyCredit =
    buySplit.sellerShare +
    (buyFunderPk.equals(seller.publicKey) ? buyAnswerRent : 0n);
  const platformBuyCredit =
    buySplit.platformShare +
    (buyFunderPk.equals(platformPk) ? buyAnswerRent : 0n);
  assert.equal(sellerLamportsAfterBuy - sellerBeforeBuy, sellerBuyCredit);
  assert.equal(platformLamportsAfterBuy - platformBeforeBuy, platformBuyCredit);
  assert.ok(escrowLamportsAfterBuy > 0n, "buy creates or keeps the escrow vault");
  assert.equal(funderLamportsAfterBuy - funderBeforeBuy, buyFunderPk.equals(seller.publicKey)
    ? sellerBuyCredit
    : buyFunderPk.equals(platformPk)
      ? platformBuyCredit
      : buyAnswerRent);
  await assertAnswersClosed(conn, answers.leave, answers.open, "after product buy");

  await openLot(buyer);
  const afterSecondOpenOwner = await coreOwnerOf(conn, minted.asset);
  assert.equal(afterSecondOpenOwner, custodyPda.toBase58());
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: buyer.publicKey.toBase58(),
    label: "after second product open",
  });
  const escrowLamportsBefore = await accountLamports(conn, escrowPda);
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
  const secondLot = await lotOf(conn, consignPda);
  const secondSplit = lotSplit(secondLot.price, secondLot.platformFeeBps);
  await assertAnswersOpen(
    conn,
    answers.leave,
    answers.open,
    programId,
    "before second product buy",
  );
  const secondFunderB58 = await answerFunderOf(conn, answers.leave);
  const secondFunderPk = new PublicKey(secondFunderB58);
  const secondAnswerRent =
    (await accountLamports(conn, answers.leave)) +
    (await accountLamports(conn, answers.open));
  const secondBuyerBefore = await balanceOf(conn, secondBuyer.publicKey);
  const sellerBeforeSecond = await balanceOf(conn, buyer.publicKey);
  const platformBeforeSecond = await balanceOf(conn, platformPk);
  const funderBeforeSecond = await balanceOf(conn, secondFunderPk);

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
  await assertStandProjectedOwner({
    conn,
    ledger: projected,
    asset: minted.asset,
    tokenId: minted.tokenId,
    expectedProjectedOwner: secondBuyer.publicKey.toBase58(),
    label: "after second product buy",
  });
  const secondBuyerAfter = await balanceOf(conn, secondBuyer.publicKey);
  const secondBuyerDelta = secondBuyerBefore - secondBuyerAfter;
  assert.equal(secondBuyerDelta, secondPlan.disclosure.total);
  const sellerLamportsAfterSecond = await balanceOf(conn, buyer.publicKey);
  const platformLamportsAfterSecond = await balanceOf(conn, platformPk);
  const escrowLamportsAfter = await accountLamports(conn, escrowPda);
  const sellerSecondCredit =
    secondSplit.sellerShare +
    (secondFunderPk.equals(buyer.publicKey) ? secondAnswerRent : 0n);
  const platformSecondCredit =
    secondSplit.platformShare +
    (secondFunderPk.equals(platformPk) ? secondAnswerRent : 0n);
  assert.equal(
    sellerLamportsAfterSecond - sellerBeforeSecond,
    sellerSecondCredit,
  );
  assert.equal(
    platformLamportsAfterSecond - platformBeforeSecond,
    platformSecondCredit,
  );
  const funderLamportsAfterSecond = await balanceOf(conn, secondFunderPk);
  assert.equal(
    funderLamportsAfterSecond - funderBeforeSecond,
    secondFunderPk.equals(buyer.publicKey)
      ? sellerSecondCredit
      : secondFunderPk.equals(platformPk)
        ? platformSecondCredit
        : secondAnswerRent,
  );
  assert.equal(escrowLamportsAfter, escrowLamportsBefore);
  await assertAnswersClosed(
    conn,
    answers.leave,
    answers.open,
    "after second product buy",
  );

  return withStandArtifactBindings({
    open: {
      computeUnits: openMeasure.computeUnits,
      bytes: openMeasure.bytes,
    },
    withdraw: {
      coreOwner: withdrawOwner,
      sellerLamports: sellerLamportsAfterWithdraw,
      funderLamports: funderLamportsAfterWithdraw,
      leaveLamportsBefore,
      openLamportsBefore,
      computeUnits: withdrawMeasure.computeUnits,
      bytes: withdrawMeasure.bytes,
    },
    buy: {
      coreOwner: buyOwner,
      buyerDelta,
      disclosureTotal,
      sellerLamports: sellerLamportsAfterBuy,
      platformLamports: platformLamportsAfterBuy,
      funderLamports: funderLamportsAfterBuy,
      escrowLamports: escrowLamportsAfterBuy,
      computeUnits: buyMeasure.computeUnits,
      bytes: buyMeasure.bytes,
    },
    secondBuy: {
      coreOwner: secondOwner,
      buyerDelta: secondBuyerDelta,
      sellerLamports: sellerLamportsAfterSecond,
      platformLamports: platformLamportsAfterSecond,
      escrowLamportsBefore,
      escrowLamportsAfter,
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
