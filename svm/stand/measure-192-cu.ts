/**
 * ADR 0026 §h remeasure: foreign-mint receive, heaviest settle, heaviest purchase.
 * `--purchase buy` uses ordinal 21 (base programs). `--purchase buy-with-limit`
 * uses BuyWithLimit (upgraded programs).
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  testnetMinStakeFloorLamports,
  testnetMinStakeLamports,
} from "../../lib/web3/min-stake-sol.ts";
import {
  ASC_IX,
  CORE_ID,
  ENCUMBRANCE_SEED_PREFIX,
  FP_IX,
  NATIVE_SETTLEMENT_ASSET,
  RPC_DEFAULT,
  SEED,
  addEncumbranceSource,
  airdrop,
  answerPdas,
  bindPassportProgram,
  buyHeadKeys,
  buyWithLimitData,
  encodeString,
  encU16,
  encU64,
  ensurePassportCommerceStack,
  ix,
  loadDeployProgramId,
  loadStandDeployerKeypair,
  mintPassportAsset,
  openAscendingDirectKeys,
  openDirectKeys,
  pda,
  sendAndMeasure,
  sendAndConfirmTransaction,
  setPassportStakingProgram,
  settleAscendingKeys,
  verifyPassportAsset,
  withOpenAnswers,
  type Conn,
  type Kp,
  type Pk,
} from "./stand-passport-commerce.ts";
import { runLiveSvmRoundTrip } from "./live-roundtrip.ts";

const require = createRequire(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../lab/package.json"),
);
const { Connection, Keypair, SystemProgram, Transaction } =
  require("@solana/web3.js") as typeof import("@solana/web3.js");

const MIN_DURATION = 3 * 24 * 60 * 60;
const MIN_PROTECTION = 7 * 24 * 60 * 60;
const RESERVE = 1000n;
const PRICE = 1_000n;

function purchaseMode(): "buy" | "buy-with-limit" {
  const i = process.argv.indexOf("--purchase");
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v === "buy" || v === "buy-with-limit") return v;
  throw new Error("usage: measure-192-cu.ts --purchase buy|buy-with-limit");
}

async function ensureStakingPair(conn: Conn, payer: Kp, stakingProgram: Pk, passProgram: Pk) {
  const [stakingConfig] = pda(stakingProgram, [Buffer.from("config")]);
  const [passConfig] = pda(passProgram, [Buffer.from("config")]);
  const [passFreeze] = pda(passProgram, [Buffer.from("freeze")]);
  if (!(await conn.getAccountInfo(passConfig))) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          passProgram,
          [
            { pubkey: passConfig, isSigner: false, isWritable: true },
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([Buffer.from([0]), Buffer.from(stakingProgram.toBytes())]),
        ),
      ),
      [payer],
    );
  }
  if (!(await conn.getAccountInfo(stakingConfig))) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          stakingProgram,
          [
            { pubkey: stakingConfig, isSigner: false, isWritable: true },
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([
            Buffer.from([0]),
            Buffer.from(passProgram.toBytes()),
            encU64(testnetMinStakeLamports()),
            encU64(testnetMinStakeFloorLamports()),
            encU64(2),
          ]),
        ),
      ),
      [payer],
    );
  }
  return { stakingConfig, passConfig, passFreeze };
}

async function joinVerifier(
  conn: Conn,
  stakingProgram: Pk,
  passProgram: Pk,
  cfgs: { stakingConfig: Pk; passConfig: Pk; passFreeze: Pk },
  verifier: Kp,
): Promise<Pk> {
  const [stakePda] = pda(stakingProgram, [
    Buffer.from("stake"),
    Buffer.from(verifier.publicKey.toBytes()),
  ]);
  if (await conn.getAccountInfo(stakePda)) return stakePda;
  const [passAsset] = pda(passProgram, [
    Buffer.from("pass"),
    Buffer.from(verifier.publicKey.toBytes()),
  ]);
  const [passMeta] = pda(passProgram, [
    Buffer.from("pass_meta"),
    Buffer.from(verifier.publicKey.toBytes()),
  ]);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        stakingProgram,
        [
          { pubkey: cfgs.stakingConfig, isSigner: false, isWritable: false },
          { pubkey: stakePda, isSigner: false, isWritable: true },
          { pubkey: verifier.publicKey, isSigner: true, isWritable: true },
          { pubkey: passProgram, isSigner: false, isWritable: false },
          { pubkey: cfgs.passConfig, isSigner: false, isWritable: true },
          { pubkey: passAsset, isSigner: false, isWritable: true },
          { pubkey: passMeta, isSigner: false, isWritable: true },
          { pubkey: cfgs.passFreeze, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        Buffer.concat([
          Buffer.from([1]),
          encU64(testnetMinStakeLamports()),
          Buffer.from([0]),
          encodeString("Measure verifier"),
          encodeString("ar://measure-pass"),
        ]),
      ),
    ),
    [verifier],
  );
  return stakePda;
}

async function main(): Promise<void> {
  const mode = purchaseMode();
  const receive = await runLiveSvmRoundTrip();
  const conn = new Connection(RPC_DEFAULT, "confirmed");
  const authority = loadStandDeployerKeypair();
  const payer = Keypair.generate();
  const platform = Keypair.generate();
  const guardian = Keypair.generate();
  const seller = Keypair.generate();
  const buyer = Keypair.generate();
  const bidder = Keypair.generate();
  const judge = Keypair.generate();
  const forfeit = Keypair.generate();
  await airdrop(conn, payer, 80);
  for (const k of [platform, guardian, seller, buyer, bidder, judge, forfeit]) {
    await airdrop(conn, k, 12);
  }
  const stack = await ensurePassportCommerceStack(conn);
  const stakingProgram = loadDeployProgramId("kar_pro_staking");
  const passProgram = loadDeployProgramId("kar_pro_pass");
  const fp = loadDeployProgramId("kar_fixed_price");
  const asc = loadDeployProgramId("kar_ascending");
  await setPassportStakingProgram(conn, stack, stakingProgram);
  const cfgs = await ensureStakingPair(conn, payer, stakingProgram, passProgram);
  const sellerStake = await joinVerifier(conn, stakingProgram, passProgram, cfgs, seller);
  const judgeStake = await joinVerifier(conn, stakingProgram, passProgram, cfgs, judge);

  const [fpConfig] = pda(fp, [SEED.consignConfig]);
  if (!(await conn.getAccountInfo(fpConfig))) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          fp,
          [
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: fpConfig, isSigner: false, isWritable: true },
            { pubkey: authority.publicKey, isSigner: true, isWritable: false },
            { pubkey: platform.publicKey, isSigner: false, isWritable: false },
            { pubkey: guardian.publicKey, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([Buffer.from([FP_IX.InitConfig]), encU16(250)]),
        ),
      ),
      [payer, authority],
    );
  }
  const [ascConfig] = pda(asc, [SEED.consignConfig]);
  if (!(await conn.getAccountInfo(ascConfig))) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          asc,
          [
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: ascConfig, isSigner: false, isWritable: true },
            { pubkey: authority.publicKey, isSigner: true, isWritable: false },
            { pubkey: platform.publicKey, isSigner: false, isWritable: false },
            { pubkey: guardian.publicKey, isSigner: false, isWritable: false },
            { pubkey: forfeit.publicKey, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([
            Buffer.from([ASC_IX.InitConfig]),
            encU16(250),
            encU64(100_000),
            encU64(3_600),
            Buffer.from(stakingProgram.toBytes()),
          ]),
        ),
      ),
      [payer, authority],
    );
  }
  await addEncumbranceSource(conn, stack, fp, ENCUMBRANCE_SEED_PREFIX);
  const fpBinding = await bindPassportProgram(
    conn,
    fp,
    fpConfig,
    authority,
    payer,
    stack.passportProgram,
  );
  const minted = await mintPassportAsset(conn, stack, payer, seller.publicKey);
  const [consign] = pda(fp, [SEED.consignment, minted.tokenId]);
  const answers = answerPdas(fp, minted.tokenId);
  const [fpCustody] = pda(fp, [SEED.custody]);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        fp,
        withOpenAnswers(
          openDirectKeys({
            seller: seller.publicKey,
            config: fpConfig,
            binding: fpBinding,
            passportConfig: stack.passportConfig,
            asset: minted.asset,
            challenge: minted.challenge,
            mayAnswerOpen: answers.open,
            consign,
            custody: fpCustody,
            payer: payer.publicKey,
          }),
          answers.leave,
          answers.open,
        ),
        Buffer.concat([
          Buffer.from([FP_IX.OpenDirect]),
          minted.tokenId,
          Buffer.alloc(32, 0),
          Buffer.from([0]),
          Buffer.alloc(32, 0),
          encU64(PRICE),
        ]),
      ),
    ),
    [seller, payer],
  );
  const [recall] = pda(fp, [SEED.recall, minted.tokenId]);
  const [escrow] = pda(fp, [SEED.escrow, minted.tokenId]);
  const buyData =
    mode === "buy"
      ? Buffer.concat([Buffer.from([FP_IX.Buy]), minted.tokenId])
      : buyWithLimitData(minted.tokenId, NATIVE_SETTLEMENT_ASSET, PRICE);
  const purchase = await sendAndMeasure(
    conn,
    payer,
    ix(
      fp,
      buyHeadKeys({
        buyer: buyer.publicKey,
        config: fpConfig,
        consign,
        binding: fpBinding,
        passportConfig: stack.passportConfig,
        asset: minted.asset,
        custody: fpCustody,
        platform: platform.publicKey,
        seller: seller.publicKey,
        agent: SystemProgram.programId,
        recall,
        payer: payer.publicKey,
        escrow,
        answerLeave: answers.leave,
        answerOpen: answers.open,
        answerFunder: payer.publicKey,
      }),
      buyData,
    ),
    [buyer, payer],
  );

  await addEncumbranceSource(conn, stack, asc, ENCUMBRANCE_SEED_PREFIX);
  const ascBinding = await bindPassportProgram(
    conn,
    asc,
    ascConfig,
    authority,
    payer,
    stack.passportProgram,
    { bindDisc: ASC_IX.BindPassportProgram },
  );

  const ascMint = await mintPassportAsset(conn, stack, payer, seller.publicKey, "ar://measure-asc");
  await verifyPassportAsset(
    conn,
    stack,
    judge,
    judgeStake,
    ascMint.tokenId,
    ascMint.asset,
    ascMint.state,
  );
  const [ascConsign] = pda(asc, [SEED.consignment, ascMint.tokenId]);
  const [auction] = pda(asc, [SEED.auction, ascMint.tokenId]);
  const [hold] = pda(asc, [SEED.hold, ascMint.tokenId]);
  const [ascEscrow] = pda(asc, [SEED.escrow, ascMint.tokenId]);
  const [ascCustody] = pda(asc, [SEED.custody]);
  const ascAnswers = answerPdas(asc, ascMint.tokenId);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        openAscendingDirectKeys({
          seller: seller.publicKey,
          config: ascConfig,
          binding: ascBinding,
          passportConfig: stack.passportConfig,
          asset: ascMint.asset,
          passportChallenge: ascMint.challenge,
          mayAnswers: [
            answerPdas(fp, ascMint.tokenId).open,
            answerPdas(asc, ascMint.tokenId).open,
          ],
          passportState: ascMint.state,
          consign: ascConsign,
          custody: ascCustody,
          payer: payer.publicKey,
          stake: sellerStake,
          stakingProgram,
          auction,
        }),
        Buffer.concat([
          Buffer.from([ASC_IX.OpenAscendingDirect]),
          ascMint.tokenId,
          Buffer.alloc(32, 0),
          encU64(RESERVE),
          encU64(MIN_DURATION),
          encU64(MIN_PROTECTION),
        ]),
      ),
    ),
    [seller, payer],
  );
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        [
          { pubkey: bidder.publicKey, isSigner: true, isWritable: true },
          { pubkey: ascConfig, isSigner: false, isWritable: false },
          { pubkey: ascConsign, isSigner: false, isWritable: true },
          { pubkey: auction, isSigner: false, isWritable: true },
          { pubkey: hold, isSigner: false, isWritable: false },
          { pubkey: ascEscrow, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        ],
        Buffer.concat([Buffer.from([ASC_IX.Bid]), ascMint.tokenId, encU64(RESERVE)]),
      ),
    ),
    [bidder, payer],
  );
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        [
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
          { pubkey: ascConfig, isSigner: false, isWritable: false },
          { pubkey: auction, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([ASC_IX.ForceAuctionEndsAt]), ascMint.tokenId, encU64(1)]),
      ),
    ),
    [authority],
  );
  const settle = await sendAndMeasure(
    conn,
    payer,
    ix(
      asc,
      settleAscendingKeys({
        caller: payer.publicKey,
        consign: ascConsign,
        auction,
        hold,
        binding: ascBinding,
        passportConfig: stack.passportConfig,
        asset: ascMint.asset,
        custody: ascCustody,
        buyer: bidder.publicKey,
        escrow: ascEscrow,
        payer: payer.publicKey,
        answerLeave: ascAnswers.leave,
        answerOpen: ascAnswers.open,
      }),
      Buffer.concat([Buffer.from([ASC_IX.Settle]), ascMint.tokenId]),
    ),
    [payer],
  );

  console.log(
    JSON.stringify({
      purchase: mode,
      foreignMintCu: receive.foreignMintCu,
      purchaseCu: purchase.cu,
      settleCu: settle.cu,
      receivePin: 139_638,
    }),
  );
  if (receive.foreignMintCu == null || receive.foreignMintCu > 139_638) {
    throw new Error(`receive CU ${receive.foreignMintCu} exceeds pin 139638`);
  }
}

await main();
