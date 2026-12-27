/**
 * ADR 0026 compatibility: lots opened on the base programs survive the six-program
 * upgrade. Phase `pre` opens a FixedPrice lot and an Ascending lot, and brings one
 * auction to a hold. Phase `post` buys, withdraws, settles, and confirms receipt.
 *
 * Keypairs created here stay in KARGAIN_192_COMPAT_DIR and are never printed.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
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
  coreOwner,
  encodeString,
  encU16,
  encU64,
  ensurePassportCommerceStack,
  holdExitAscendingKeys,
  ix,
  loadDeployProgramId,
  loadStandDeployerKeypair,
  mintPassportAsset,
  openAscendingDirectKeys,
  openDirectKeys,
  pda,
  sendAndConfirmTransaction,
  setPassportStakingProgram,
  settleAscendingKeys,
  verifyPassportAsset,
  withOpenAnswers,
  type Conn,
  type Kp,
  type Pk,
} from "./stand-passport-commerce.ts";

const require = createRequire(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../lab/package.json"),
);
const { Connection, Keypair, PublicKey, SystemProgram, Transaction } =
  require("@solana/web3.js") as typeof import("@solana/web3.js");

const MIN_DURATION = 3 * 24 * 60 * 60;
const MIN_PROTECTION = 7 * 24 * 60 * 60;
const RESERVE = 1000n;
const FEE_BPS = 250;
const CHALLENGE_BOND = 100_000n;
const CHALLENGE_WINDOW = 3_600n;
const STAND_UNBONDING_SECS = 2n;
const PRICE = 1_000n;
const NO_AGENT = new PublicKey(Buffer.alloc(32));

type CompatState = {
  platform: string;
  seller: string;
  buyer: string;
  bidder: string;
  judge: string;
  buyTokenId: string;
  withdrawTokenId: string;
  holdTokenId: string;
  settleTokenId: string;
};

function compatDir(): string {
  const dir = process.env.KARGAIN_192_COMPAT_DIR;
  if (dir === undefined || dir === "") {
    throw new Error("KARGAIN_192_COMPAT_DIR is required");
  }
  return dir;
}

function kpPath(name: string): string {
  return path.join(compatDir(), `${name}.json`);
}

function saveKp(name: string, kp: Kp): void {
  writeFileSync(kpPath(name), JSON.stringify(Array.from(kp.secretKey)));
}

function loadKp(name: string): Kp {
  const raw = JSON.parse(readFileSync(kpPath(name), "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function statePath(): string {
  return path.join(compatDir(), "state.json");
}

function saveState(state: CompatState): void {
  writeFileSync(statePath(), JSON.stringify(state));
}

function loadState(): CompatState {
  return JSON.parse(readFileSync(statePath(), "utf8")) as CompatState;
}

function tokenHex(id: Buffer): string {
  return id.toString("hex");
}

function tokenBuf(hex: string): Buffer {
  return Buffer.from(hex, "hex");
}

async function ensureStakingPair(
  conn: Conn,
  payer: Kp,
  stakingProgram: Pk,
  passProgram: Pk,
) {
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
            encU64(STAND_UNBONDING_SECS),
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
  stakingConfig: Pk,
  passConfig: Pk,
  passFreeze: Pk,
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
          { pubkey: stakingConfig, isSigner: false, isWritable: false },
          { pubkey: stakePda, isSigner: false, isWritable: true },
          { pubkey: verifier.publicKey, isSigner: true, isWritable: true },
          { pubkey: passProgram, isSigner: false, isWritable: false },
          { pubkey: passConfig, isSigner: false, isWritable: true },
          { pubkey: passAsset, isSigner: false, isWritable: true },
          { pubkey: passMeta, isSigner: false, isWritable: true },
          { pubkey: passFreeze, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
          Buffer.concat([
          Buffer.from([1]),
          encU64(testnetMinStakeLamports()),
          Buffer.from([0]),
          encodeString("Compat verifier"),
          encodeString("ar://compat-pass"),
        ]),
      ),
    ),
    [verifier],
  );
  return stakePda;
}

function mayAnswers(tokenId: Buffer): Pk[] {
  return [
    answerPdas(loadDeployProgramId("kar_fixed_price"), tokenId).open,
    answerPdas(loadDeployProgramId("kar_ascending"), tokenId).open,
  ];
}

async function runPre(): Promise<void> {
  mkdirSync(compatDir(), { recursive: true });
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
  await airdrop(conn, authority, 20);
  await airdrop(conn, payer, 80);
  for (const k of [platform, guardian, seller, buyer, bidder, judge, forfeit]) {
    await airdrop(conn, k, 12);
  }
  for (const [name, kp] of [
    ["payer", payer],
    ["platform", platform],
    ["seller", seller],
    ["buyer", buyer],
    ["bidder", bidder],
    ["judge", judge],
  ] as const) {
    saveKp(name, kp);
  }

  const stack = await ensurePassportCommerceStack(conn);
  const stakingProgram = loadDeployProgramId("kar_pro_staking");
  const passProgram = loadDeployProgramId("kar_pro_pass");
  const fp = loadDeployProgramId("kar_fixed_price");
  const asc = loadDeployProgramId("kar_ascending");
  await setPassportStakingProgram(conn, stack, stakingProgram);
  const stake = await ensureStakingPair(conn, payer, stakingProgram, passProgram);
  const sellerStake = await joinVerifier(
    conn,
    stakingProgram,
    passProgram,
    stake.stakingConfig,
    stake.passConfig,
    stake.passFreeze,
    seller,
  );
  const judgeStake = await joinVerifier(
    conn,
    stakingProgram,
    passProgram,
    stake.stakingConfig,
    stake.passConfig,
    stake.passFreeze,
    judge,
  );

  const [fpConfig] = pda(fp, [SEED.consignConfig]);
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
        Buffer.concat([Buffer.from([FP_IX.InitConfig]), encU16(FEE_BPS)]),
      ),
    ),
    [payer, authority],
  );
  const [ascConfig] = pda(asc, [SEED.consignConfig]);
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
          encU16(FEE_BPS),
          encU64(CHALLENGE_BOND),
          encU64(CHALLENGE_WINDOW),
          Buffer.from(stakingProgram.toBytes()),
        ]),
      ),
    ),
    [payer, authority],
  );

  await addEncumbranceSource(conn, stack, fp, ENCUMBRANCE_SEED_PREFIX);
  const fpBinding = await bindPassportProgram(
    conn,
    fp,
    fpConfig,
    authority,
    payer,
    stack.passportProgram,
  );
  const [fpCustody] = pda(fp, [SEED.custody]);
  const [ascCustody] = pda(asc, [SEED.custody]);

  const buyTokenId = await openFpLot();
  const withdrawTokenId = await openFpLot();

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

  async function openFpLot(): Promise<Buffer> {
    const minted = await mintPassportAsset(conn, stack, payer, seller.publicKey);
    const [consign] = pda(fp, [SEED.consignment, minted.tokenId]);
    const answers = answerPdas(fp, minted.tokenId);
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
    return minted.tokenId;
  }

  async function openAscLot(): Promise<Buffer> {
    const minted = await mintPassportAsset(
      conn,
      stack,
      payer,
      seller.publicKey,
      "ar://compat-asc",
    );
    await verifyPassportAsset(
      conn,
      stack,
      judge,
      judgeStake,
      minted.tokenId,
      minted.asset,
      minted.state,
    );
    const [consign] = pda(asc, [SEED.consignment, minted.tokenId]);
    const [auction] = pda(asc, [SEED.auction, minted.tokenId]);
    const answers = answerPdas(asc, minted.tokenId);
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
            asset: minted.asset,
            passportChallenge: minted.challenge,
            mayAnswers: mayAnswers(minted.tokenId),
            passportState: minted.state,
            consign,
            custody: ascCustody,
            payer: payer.publicKey,
            stake: sellerStake,
            stakingProgram,
            auction,
          }),
          Buffer.concat([
            Buffer.from([ASC_IX.OpenAscendingDirect]),
            minted.tokenId,
            Buffer.alloc(32, 0),
            encU64(RESERVE),
            encU64(MIN_DURATION),
            encU64(MIN_PROTECTION),
          ]),
        ),
      ),
      [seller, payer],
    );
    const [hold] = pda(asc, [SEED.hold, minted.tokenId]);
    const [escrow] = pda(asc, [SEED.escrow, minted.tokenId]);
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          asc,
          [
            { pubkey: bidder.publicKey, isSigner: true, isWritable: true },
            { pubkey: ascConfig, isSigner: false, isWritable: false },
            { pubkey: consign, isSigner: false, isWritable: true },
            { pubkey: auction, isSigner: false, isWritable: true },
            { pubkey: hold, isSigner: false, isWritable: false },
            { pubkey: escrow, isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          ],
          Buffer.concat([Buffer.from([ASC_IX.Bid]), minted.tokenId, encU64(RESERVE)]),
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
          Buffer.concat([
            Buffer.from([ASC_IX.ForceAuctionEndsAt]),
            minted.tokenId,
            encU64(1),
          ]),
        ),
      ),
      [authority],
    );
    return minted.tokenId;
  }

  const holdTokenId = await openAscLot();
  const [holdAuction] = pda(asc, [SEED.auction, holdTokenId]);
  const [holdPda] = pda(asc, [SEED.hold, holdTokenId]);
  const [holdConsign] = pda(asc, [SEED.consignment, holdTokenId]);
  const holdAnswers = answerPdas(asc, holdTokenId);
  const [holdAsset] = pda(stack.passportProgram, [SEED.asset, holdTokenId]);
  const [holdEscrow] = pda(asc, [SEED.escrow, holdTokenId]);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        settleAscendingKeys({
          caller: payer.publicKey,
          consign: holdConsign,
          auction: holdAuction,
          hold: holdPda,
          binding: ascBinding,
          passportConfig: stack.passportConfig,
          asset: holdAsset,
          custody: ascCustody,
          buyer: bidder.publicKey,
          escrow: holdEscrow,
          payer: payer.publicKey,
          answerLeave: holdAnswers.leave,
          answerOpen: holdAnswers.open,
        }),
        Buffer.concat([Buffer.from([ASC_IX.Settle]), holdTokenId]),
      ),
    ),
    [payer],
  );
  const holdInfo = await conn.getAccountInfo(holdPda);
  assert.ok(holdInfo, "auction reached a hold before upgrade");
  assert.equal(
    coreOwner((await conn.getAccountInfo(holdAsset))!.data as Buffer).toBase58(),
    bidder.publicKey.toBase58(),
  );

  const settleTokenId = await openAscLot();

  saveState({
    platform: platform.publicKey.toBase58(),
    seller: seller.publicKey.toBase58(),
    buyer: buyer.publicKey.toBase58(),
    bidder: bidder.publicKey.toBase58(),
    judge: judge.publicKey.toBase58(),
    buyTokenId: tokenHex(buyTokenId),
    withdrawTokenId: tokenHex(withdrawTokenId),
    holdTokenId: tokenHex(holdTokenId),
    settleTokenId: tokenHex(settleTokenId),
  });
  console.log("compat pre: lots open, one auction in hold");
}

async function runPost(): Promise<void> {
  const conn = new Connection(RPC_DEFAULT, "confirmed");
  const authority = loadStandDeployerKeypair();
  const payer = loadKp("payer");
  const platform = loadKp("platform");
  const seller = loadKp("seller");
  const buyer = loadKp("buyer");
  const bidder = loadKp("bidder");
  const state = loadState();
  const stack = await ensurePassportCommerceStack(conn);
  const fp = loadDeployProgramId("kar_fixed_price");
  const asc = loadDeployProgramId("kar_ascending");
  const [fpConfig] = pda(fp, [SEED.consignConfig]);
  const [ascConfig] = pda(asc, [SEED.consignConfig]);
  const [fpBinding] = pda(fp, [SEED.passportBind]);
  const [ascBinding] = pda(asc, [SEED.passportBind]);
  const [fpCustody] = pda(fp, [SEED.custody]);
  const [ascCustody] = pda(asc, [SEED.custody]);

  const buyId = tokenBuf(state.buyTokenId);
  const [buyConsign] = pda(fp, [SEED.consignment, buyId]);
  const [buyAsset] = pda(stack.passportProgram, [SEED.asset, buyId]);
  const [buyRecall] = pda(fp, [SEED.recall, buyId]);
  const [buyEscrow] = pda(fp, [SEED.escrow, buyId]);
  const buyAnswers = answerPdas(fp, buyId);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        fp,
        buyHeadKeys({
          buyer: buyer.publicKey,
          config: fpConfig,
          consign: buyConsign,
          binding: fpBinding,
          passportConfig: stack.passportConfig,
          asset: buyAsset,
          custody: fpCustody,
          platform: platform.publicKey,
          seller: seller.publicKey,
          agent: NO_AGENT,
          recall: buyRecall,
          payer: payer.publicKey,
          escrow: buyEscrow,
          answerLeave: buyAnswers.leave,
          answerOpen: buyAnswers.open,
          answerFunder: payer.publicKey,
        }),
        buyWithLimitData(buyId, NATIVE_SETTLEMENT_ASSET, PRICE),
      ),
    ),
    [buyer, payer],
  );
  assert.equal(
    coreOwner((await conn.getAccountInfo(buyAsset))!.data as Buffer).toBase58(),
    buyer.publicKey.toBase58(),
    "buy after upgrade",
  );

  const withdrawId = tokenBuf(state.withdrawTokenId);
  const [wConsign] = pda(fp, [SEED.consignment, withdrawId]);
  const [wAsset] = pda(stack.passportProgram, [SEED.asset, withdrawId]);
  const [wRecall] = pda(fp, [SEED.recall, withdrawId]);
  const wAnswers = answerPdas(fp, withdrawId);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        fp,
        [
          { pubkey: seller.publicKey, isSigner: true, isWritable: false },
          { pubkey: wConsign, isSigner: false, isWritable: true },
          { pubkey: wRecall, isSigner: false, isWritable: true },
          { pubkey: fpBinding, isSigner: false, isWritable: false },
          { pubkey: stack.passportConfig, isSigner: false, isWritable: false },
          { pubkey: wAsset, isSigner: false, isWritable: true },
          { pubkey: fpCustody, isSigner: false, isWritable: false },
          { pubkey: seller.publicKey, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: wAnswers.leave, isSigner: false, isWritable: true },
          { pubkey: wAnswers.open, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        ],
        Buffer.concat([Buffer.from([FP_IX.OwnerWithdraw]), withdrawId]),
      ),
    ),
    [seller, payer],
  );
  assert.equal(
    coreOwner((await conn.getAccountInfo(wAsset))!.data as Buffer).toBase58(),
    seller.publicKey.toBase58(),
    "withdraw after upgrade",
  );

  const settleId = tokenBuf(state.settleTokenId);
  const [sConsign] = pda(asc, [SEED.consignment, settleId]);
  const [sAuction] = pda(asc, [SEED.auction, settleId]);
  const [sHold] = pda(asc, [SEED.hold, settleId]);
  const [sAsset] = pda(stack.passportProgram, [SEED.asset, settleId]);
  const [sEscrow] = pda(asc, [SEED.escrow, settleId]);
  const sAnswers = answerPdas(asc, settleId);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        settleAscendingKeys({
          caller: payer.publicKey,
          consign: sConsign,
          auction: sAuction,
          hold: sHold,
          binding: ascBinding,
          passportConfig: stack.passportConfig,
          asset: sAsset,
          custody: ascCustody,
          buyer: bidder.publicKey,
          escrow: sEscrow,
          payer: payer.publicKey,
          answerLeave: sAnswers.leave,
          answerOpen: sAnswers.open,
        }),
        Buffer.concat([Buffer.from([ASC_IX.Settle]), settleId]),
      ),
    ),
    [payer],
  );
  assert.ok(await conn.getAccountInfo(sHold), "settle after upgrade");

  async function confirm(tokenId: Buffer): Promise<void> {
    const [consign] = pda(asc, [SEED.consignment, tokenId]);
    const [hold] = pda(asc, [SEED.hold, tokenId]);
    const [challenge] = pda(asc, [SEED.challenge, tokenId]);
    const [escrow] = pda(asc, [SEED.escrow, tokenId]);
    const answers = answerPdas(asc, tokenId);
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          asc,
          [
            { pubkey: authority.publicKey, isSigner: true, isWritable: false },
            { pubkey: ascConfig, isSigner: false, isWritable: false },
            { pubkey: hold, isSigner: false, isWritable: true },
          ],
          Buffer.concat([
            Buffer.from([ASC_IX.ForceHoldClock]),
            tokenId,
            encU64(1),
            encU64(0),
            encU64(1),
          ]),
        ),
      ),
      [authority],
    );
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(
        ix(
          asc,
          holdExitAscendingKeys({
            buyerOrCaller: bidder.publicKey,
            buyerIsSigner: true,
            config: ascConfig,
            consign,
            hold,
            modeChallenge: challenge,
            escrow,
            platform: platform.publicKey,
            seller: seller.publicKey,
            agent: NO_AGENT,
            payer: payer.publicKey,
            binding: ascBinding,
            passportConfig: stack.passportConfig,
            answerLeave: answers.leave,
            answerOpen: answers.open,
            answerFunder: payer.publicKey,
          }),
          Buffer.concat([Buffer.from([ASC_IX.ConfirmReceipt]), tokenId]),
        ),
      ),
      [bidder, payer],
    );
  }

  await confirm(tokenBuf(state.holdTokenId));
  await confirm(settleId);
  console.log("compat post: buy, withdraw, settle, confirm receipt");
}

async function runGuardian(guardianB58: string): Promise<void> {
  const conn = new Connection(RPC_DEFAULT, "confirmed");
  const authority = loadStandDeployerKeypair();
  const guardian = new PublicKey(guardianB58);
  const fp = loadDeployProgramId("kar_fixed_price");
  const asc = loadDeployProgramId("kar_ascending");
  const [fpCfg] = pda(fp, [SEED.consignConfig]);
  const [ascCfg] = pda(asc, [SEED.consignConfig]);
  const data = Buffer.concat([Buffer.from([FP_IX.SetGuardian]), guardian.toBuffer()]);
  const ascData = Buffer.concat([Buffer.from([ASC_IX.SetGuardian]), guardian.toBuffer()]);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        fp,
        [
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
          { pubkey: fpCfg, isSigner: false, isWritable: true },
        ],
        data,
      ),
    ),
    [authority],
  );
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      ix(
        asc,
        [
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
          { pubkey: ascCfg, isSigner: false, isWritable: true },
        ],
        ascData,
      ),
    ),
    [authority],
  );
  console.log("compat guardian: SetGuardian on both sale programs");
}

const phase = process.argv[2];
if (phase === "pre") {
  await runPre();
} else if (phase === "post") {
  await runPost();
} else if (phase === "guardian") {
  const guardian = process.argv[3];
  if (!guardian) throw new Error("usage: live-upgrade-compat.ts guardian <public-key>");
  await runGuardian(guardian);
} else {
  throw new Error("usage: live-upgrade-compat.ts pre|post|guardian <public-key>");
}
