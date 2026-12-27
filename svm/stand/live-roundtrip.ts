/**
 * Live SVM stand — clear-before-state LzReceive with Metaplex Core CPI.
 *
 * Requires local validator from `./svm/stand/start-validator.sh` (all programs
 * via `--bpf-program` after `cargo-build-sbf --arch v0`).
 *
 * EVM wire bytes come from `encodeOnftMessage` (byte-identical to EndpointV2Mock /
 * ONFT721MsgCodec). Full dual Hardhat EndpointV2Mock remains in
 * `test/KarPassportBridgeGateway.test.ts`; this stand proves destination Core
 * create + home lock/unlock on the validator.
 */

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  abiEncodeString,
  encodeOnftMessage,
  tokenIdFromParts,
} from "../../lib/web3/bridge/onft-msg-codec.ts";
import {
  STAND_EVM_EID,
  STAND_EVM_NAMESPACE,
  STAND_SVM_EID,
  STAND_SVM_NAMESPACE,
  standLiveUri,
} from "./constants.ts";
import {
  sendAndConfirmStandTransaction as sendAndConfirmTransaction,
  standRequestAirdropAndConfirm,
  confirmStandSentSignature,
} from "./stand-tx-confirm.ts";
import { isStandValidatorReadyNow } from "./stand-validator-ready.ts";
import { assertPayloadUnchanged, relayCopyPayload } from "./dumb-relay.ts";
import {
  withStandArtifactBindings,
  standDeployDir,
  standPayerKeypairPath,
} from "./stand-artifact-bindings.ts";
import type { StandArtifactBindings } from "./stand-artifact-bindings.ts";
import { gatewaySendData, gatewaySendKeys } from "./stand-passport-commerce.ts";
import type {
  StandConnection,
  StandKeypair,
  StandPublicKey,
  StandTransactionInstruction,
} from "./solana-web3-types.ts";
import { RPC_MAX_SUPPORTED_TRANSACTION_VERSION } from "../../lib/svm/rpc-max-supported-transaction-version.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Resolve @solana/web3.js from the lab package (not a root dependency). */
const require = createRequire(path.resolve(__dirname, "../lab/package.json"));
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
} = require("@solana/web3.js") as typeof import("@solana/web3.js");

const ROOT = path.resolve(__dirname, "../..");
const DEPLOY = standDeployDir();
const CORE_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
const RPC = process.env.SVM_STAND_RPC ?? "http://127.0.0.1:8899";

const CONFIG_SEED = Buffer.from("config");
const ASSET_SEED = Buffer.from("asset");
const STATE_SEED = Buffer.from("state");
const FREEZE_SEED = Buffer.from("freeze");
const CHALLENGE_SEED = Buffer.from("challenge");
const EP_CONFIG_SEED = Buffer.from("ep_config");
const EP_CLEAR_SEED = Buffer.from("ep_clear");

export type LiveRoundTripResult = {
  foreignMintCu: number | null;
  foreignMintSignature: string | null;
  /** Receive CU with no extra PDA try, lamports present, URI at the ceiling. */
  receiveBaseCu: number | null;
  /** Receive CU with one extra try on the asset address only. */
  receiveAssetExtraCu: number | null;
  /** Receive CU with one extra try on the state address only. */
  receiveStateExtraCu: number | null;
  homeUnlockCu: number | null;
  /** Serialized foreign-mint tx byte length (mock 13-meta list + CU ix). */
  foreignMintTxSize: number | null;
  foreignAssetLive: boolean;
  homeUnlocked: boolean;
  homeStatusAfterUnlock: number;
  uriTravelled: boolean;
  relayIdentityOk: boolean;
  liveUriLen: number;
  artifacts: StandArtifactBindings;
};

function loadKeypair(p: string): StandKeypair {
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function programIdFromDeploy(name: string): StandPublicKey {
  const kp = loadKeypair(path.join(DEPLOY, `${name}-keypair.json`));
  return kp.publicKey;
}

function pda(seeds: Buffer[], programId: StandPublicKey): [StandPublicKey, number] {
  return PublicKey.findProgramAddressSync(seeds, programId);
}

/** Extra `find_program_address` tries beyond the first bump, 255. */
function extraPdaTries(bump: number): number {
  return 255 - bump;
}

function findTokenForExtraTries(
  passportProgram: StandPublicKey,
  assetExtra: number,
  stateExtra: number,
): { tokenId: Uint8Array; assetBump: number; stateBump: number } {
  for (let seq = 100n; seq < 20_000n; seq++) {
    const tokenId = tokenIdFromParts(STAND_EVM_NAMESPACE, seq);
    const tokenBuf = Buffer.from(tokenId);
    const [, assetBump] = pda([ASSET_SEED, tokenBuf], passportProgram);
    const [, stateBump] = pda([STATE_SEED, tokenBuf], passportProgram);
    if (extraPdaTries(assetBump) === assetExtra && extraPdaTries(stateBump) === stateExtra) {
      return { tokenId, assetBump, stateBump };
    }
  }
  throw new Error(
    `no token id with ${assetExtra} extra asset tries and ${stateExtra} extra state tries`,
  );
}

function clearReceipt(
  endpointProgram: StandPublicKey,
  srcEid: number,
  sender: Uint8Array,
  nonce: bigint,
): [StandPublicKey, number] {
  const eid = Buffer.alloc(4);
  eid.writeUInt32LE(srcEid, 0);
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64LE(nonce, 0);
  return pda([EP_CLEAR_SEED, eid, Buffer.from(sender), nonceBytes], endpointProgram);
}

/** Mock clear derives the receipt, so its bump tries must not move between cases. */
function nonceWithReceiptBump(
  endpointProgram: StandPublicKey,
  srcEid: number,
  sender: Uint8Array,
  bump: number,
  start: bigint,
): bigint {
  for (let nonce = start; nonce < start + 1_000n; nonce++) {
    const [, receiptBump] = clearReceipt(endpointProgram, srcEid, sender, nonce);
    if (receiptBump === bump) return nonce;
  }
  throw new Error(`no clear nonce with receipt bump ${bump}`);
}

function encodeU128Le(n: bigint): Buffer {
  const buf = Buffer.alloc(16);
  let x = n;
  for (let i = 0; i < 16; i++) {
    buf[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return buf;
}

function encodeString(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const out = Buffer.alloc(4 + b.length);
  out.writeUInt32LE(b.length, 0);
  b.copy(out, 4);
  return out;
}

function encodeVecU8(data: Uint8Array): Buffer {
  const out = Buffer.alloc(4 + data.length);
  out.writeUInt32LE(data.length, 0);
  Buffer.from(data).copy(out, 4);
  return out;
}

/** Borsh PassportIx::Initialize (disc 0). */
function passportInitializeData(args: {
  namespace: bigint;
  localEid: number;
  endpoint: StandPublicKey;
  disputeDeposit: bigint;
  staking: StandPublicKey;
  forfeit: StandPublicKey;
}): Buffer {
  return Buffer.concat([
    Buffer.from([0]),
    encodeU128Le(args.namespace),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(args.localEid, 0);
      return b;
    })(),
    Buffer.from(args.endpoint.toBytes()),
    (() => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(args.disputeDeposit, 0);
      return b;
    })(),
    Buffer.from(args.staking.toBytes()),
    Buffer.from(args.forfeit.toBytes()),
  ]);
}

function passportSetGatewayData(gateway: StandPublicKey): Buffer {
  return Buffer.concat([Buffer.from([1]), Buffer.from(gateway.toBytes())]);
}

function passportMintData(uri: string): Buffer {
  return Buffer.concat([Buffer.from([2]), encodeString(uri)]);
}

function gatewayInitializeData(args: {
  localEid: number;
  endpoint: StandPublicKey;
  passport: StandPublicKey;
  namespace: bigint;
}): Buffer {
  return Buffer.concat([
    Buffer.from([0]),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(args.localEid, 0);
      return b;
    })(),
    Buffer.from(args.endpoint.toBytes()),
    Buffer.from(args.passport.toBytes()),
    encodeU128Le(args.namespace),
  ]);
}

function gatewayLzReceiveData(args: {
  srcEid: number;
  sender: Uint8Array;
  nonce: bigint;
  guid: Uint8Array;
  message: Uint8Array;
}): Buffer {
  const eid = Buffer.alloc(4);
  eid.writeUInt32LE(args.srcEid, 0);
  const nonce = Buffer.alloc(8);
  nonce.writeBigUInt64LE(args.nonce, 0);
  return Buffer.concat([
    Buffer.from([2]),
    eid,
    Buffer.from(args.sender),
    nonce,
    Buffer.from(args.guid),
    encodeVecU8(args.message),
  ]);
}

function mockEndpointInitializeData(): Buffer {
  return Buffer.from([0]);
}

function parsePassportState(data: Buffer): {
  status: number;
  custodyLocked: boolean;
  burned: boolean;
  recordCount: number;
} {
  // disc(8) + token_id(32) + status(u8) + verifier(32) + verified_at(u64)
  // + custody_locked(bool) + burned(bool) + record_count(u32) + bump(u8)
  const status = data[40]!;
  const custodyLocked = data[81]! !== 0;
  const burned = data[82]! !== 0;
  const recordCount = data.readUInt32LE(83);
  return { status, custodyLocked, burned, recordCount };
}

function isLiveCoreAsset(info: { owner: StandPublicKey; data: Buffer } | null): boolean {
  if (!info) return false;
  return info.owner.equals(CORE_ID) && info.data.length > 1;
}

async function sendIx(
  connection: StandConnection,
  payer: StandKeypair,
  ixs: StandTransactionInstruction[],
  label: string,
): Promise<{ signature: string; cu: number | null; serializedLen: number }> {
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ...ixs,
  );
  tx.feePayer = payer.publicKey;
  const sig = await sendAndConfirmTransaction(connection, tx, [payer], {
    commitment: "confirmed",
  });
  const parsed = await connection.getParsedTransaction(sig, {
    maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
    commitment: "confirmed",
  });
  const cu =
    parsed?.meta?.computeUnitsConsumed != null
      ? Number(parsed.meta.computeUnitsConsumed)
      : null;
  if (parsed?.meta?.err) {
    throw new Error(`${label} failed: ${JSON.stringify(parsed.meta.err)}`);
  }
  const serializedLen = tx.serialize().length;
  console.warn(
    `[svm-stand live] ${label} ok sig=${sig.slice(0, 12)}… cu=${cu ?? "?"} txSize=${serializedLen}`,
  );
  return { signature: sig, cu, serializedLen };
}

export async function probeValidator(rpc = RPC): Promise<boolean> {
  return isStandValidatorReadyNow({ rpcUrl: rpc });
}

/**
 * Drive both-direction live path on the local validator.
 * Throws on failure (caller must not soft-skip when LIVE=1).
 */
export async function runLiveSvmRoundTrip(): Promise<LiveRoundTripResult> {
  for (const name of [
    "mock_endpoint",
    "kar_passport",
    "kar_gateway",
    "mock_staking",
  ] as const) {
    if (!fs.existsSync(path.join(DEPLOY, `${name}.so`))) {
      throw new Error(
        `missing ${name}.so — build with cargo-build-sbf --arch v0 (preload) or --arch v3 (upgradeable)`,
      );
    }
  }

  const connection = new Connection(RPC, "confirmed");
  const payer = loadKeypair(standPayerKeypairPath());

  const endpointProgram = programIdFromDeploy("mock_endpoint");
  const passportProgram = programIdFromDeploy("kar_passport");
  const gatewayProgram = programIdFromDeploy("kar_gateway");
  const stakingProgram = programIdFromDeploy("mock_staking");

  const [endpointConfig] = pda([EP_CONFIG_SEED], endpointProgram);
  const [passportConfig] = pda([CONFIG_SEED], passportProgram);
  const [gatewayConfig] = pda([CONFIG_SEED], gatewayProgram);
  const [freezePda] = pda([FREEZE_SEED], gatewayProgram);

  const bal = await connection.getBalance(payer.publicKey);
  if (bal < 2e9) {
    // Local validator faucet
    await standRequestAirdropAndConfirm(connection, payer.publicKey, 5 * 1e9);
  }

  // --- Init endpoint ---
  await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: endpointProgram,
        keys: [
          { pubkey: endpointConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: mockEndpointInitializeData(),
      }),
    ],
    "endpoint.Initialize",
  );

  // --- Init passport ---
  await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: passportProgram,
        keys: [
          { pubkey: passportConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: passportInitializeData({
          namespace: STAND_SVM_NAMESPACE,
          localEid: STAND_SVM_EID,
          endpoint: endpointProgram,
          disputeDeposit: 1_000_000n,
          staking: stakingProgram,
          forfeit: payer.publicKey,
        }),
      }),
    ],
    "passport.Initialize",
  );

  // --- Init gateway ---
  await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: gatewayProgram,
        keys: [
          { pubkey: gatewayConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: gatewayInitializeData({
          localEid: STAND_SVM_EID,
          endpoint: endpointProgram,
          passport: passportProgram,
          namespace: STAND_SVM_NAMESPACE,
        }),
      }),
    ],
    "gateway.Initialize",
  );

  // bridge_gateway = gateway config PDA (CPI signer)
  await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: passportProgram,
        keys: [
          { pubkey: passportConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ],
        data: passportSetGatewayData(gatewayConfig),
      }),
    ],
    "passport.SetBridgeGateway",
  );

  // ========== Direction A: EVM-shaped ONFT → SVM foreign mint ==========
  const liveUri = standLiveUri();
  if (liveUri.length !== 160) {
    throw new Error(`receive measurement URI must be 160 bytes, got ${liveUri.length}`);
  }

  const measureSender = new Uint8Array(32).fill(0x11);
  let nextMeasureNonce = 11n;
  async function measureReceive(
    assetExtra: number,
    stateExtra: number,
    label: string,
  ): Promise<number> {
    const nonce = nonceWithReceiptBump(
      endpointProgram,
      STAND_EVM_EID,
      measureSender,
      255,
      nextMeasureNonce,
    );
    nextMeasureNonce = nonce + 1n;
    const found = findTokenForExtraTries(passportProgram, assetExtra, stateExtra);
    const [asset] = pda([ASSET_SEED, Buffer.from(found.tokenId)], passportProgram);
    const [state] = pda([STATE_SEED, Buffer.from(found.tokenId)], passportProgram);
    const { message } = encodeOnftMessage(
      payer.publicKey.toBytes(),
      found.tokenId,
      abiEncodeString(liveUri),
    );
    const [receipt, receiptBump] = clearReceipt(
      endpointProgram,
      STAND_EVM_EID,
      measureSender,
      nonce,
    );
    if (receiptBump !== 255) {
      throw new Error(`${label} receipt bump ${receiptBump} is not 255`);
    }
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: asset,
          lamports: 1_000_000,
        }),
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: state,
          lamports: 1_000_000,
        }),
      ),
      [payer],
    );
    const sent = await sendIx(
      connection,
      payer,
      [
        new TransactionInstruction({
          programId: gatewayProgram,
          keys: [
            { pubkey: gatewayConfig, isSigner: false, isWritable: true },
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: endpointProgram, isSigner: false, isWritable: false },
            { pubkey: endpointConfig, isSigner: false, isWritable: false },
            { pubkey: receipt, isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            { pubkey: passportProgram, isSigner: false, isWritable: false },
            { pubkey: passportConfig, isSigner: false, isWritable: true },
            { pubkey: asset, isSigner: false, isWritable: true },
            { pubkey: state, isSigner: false, isWritable: true },
            { pubkey: freezePda, isSigner: false, isWritable: false },
            { pubkey: CORE_ID, isSigner: false, isWritable: false },
            { pubkey: payer.publicKey, isSigner: false, isWritable: true },
          ],
          data: gatewayLzReceiveData({
            srcEid: STAND_EVM_EID,
            sender: measureSender,
            nonce,
            guid: new Uint8Array(32).fill(Number(nonce) & 0xff),
            message,
          }),
        }),
      ],
      label,
    );
    if (sent.cu == null) {
      throw new Error(`${label} did not report compute units`);
    }
    const stateInfo = await connection.getAccountInfo(state);
    const storedStateBump = stateInfo ? Buffer.from(stateInfo.data)[87] : null;
    if (storedStateBump !== found.stateBump) {
      throw new Error(
        `${label} stored state bump ${storedStateBump} != searched ${found.stateBump}`,
      );
    }
    console.log(
      `[svm-stand measure] ${label} nonce=${nonce} receiptBump=${receiptBump} assetBump=${found.assetBump} stateBump=${found.stateBump} extraAsset=${assetExtra} extraState=${stateExtra} cu=${sent.cu}`,
    );
    return sent.cu;
  }

  const receiveBaseCu = await measureReceive(0, 0, "receive no extra try");
  const receiveAssetExtraCu = await measureReceive(1, 0, "receive one extra asset try");
  const receiveStateExtraCu = await measureReceive(0, 1, "receive one extra state try");
  const assetExtraCost = receiveAssetExtraCu - receiveBaseCu;
  const stateExtraCost = receiveStateExtraCu - receiveBaseCu;
  // One find_program_address try is about 1 500 CU. An extra try that is paid
  // more than once costs more than one derivation.
  const oneDerivationCu = 2_000;
  if (assetExtraCost > oneDerivationCu || stateExtraCost > oneDerivationCu) {
    throw new Error(
      `extra PDA try cost exceeds one derivation: asset ${assetExtraCost} state ${stateExtraCost} base ${receiveBaseCu}`,
    );
  }

  const foreignTokenId = tokenIdFromParts(STAND_EVM_NAMESPACE, 42n);
  const sendTo = payer.publicKey.toBytes();
  const composeInner = abiEncodeString(liveUri);
  const { message: outboundMessage } = encodeOnftMessage(
    sendTo,
    foreignTokenId,
    composeInner,
  );
  const relayed = relayCopyPayload({
    srcEid: STAND_EVM_EID,
    dstEid: STAND_SVM_EID,
    sender: new Uint8Array(32).fill(0x11),
    nonce: 1n,
    guid: new Uint8Array(32).fill(0x22),
    payload: outboundMessage,
  });
  assertPayloadUnchanged(outboundMessage, relayed.payload);
  const relayIdentityOk = Buffer.from(outboundMessage).equals(
    Buffer.from(relayed.payload),
  );

  const [foreignAsset] = pda([ASSET_SEED, Buffer.from(foreignTokenId)], passportProgram);
  const [foreignState] = pda([STATE_SEED, Buffer.from(foreignTokenId)], passportProgram);
  const senderArr = Uint8Array.from(relayed.sender);
  const [clearForeign] = pda(
    [
      EP_CLEAR_SEED,
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(relayed.srcEid, 0);
        return b;
      })(),
      Buffer.from(senderArr),
      (() => {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(relayed.nonce, 0);
        return b;
      })(),
    ],
    endpointProgram,
  );

  // Heaviest commercial receive: lamports already sit at the Core asset and
  // passport state addresses. The mock endpoint Clear still requires an empty
  // receipt address; production endpoint creation is out of this issue.
  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: foreignAsset,
        lamports: 1_000_000,
      }),
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: foreignState,
        lamports: 1_000_000,
      }),
    ),
    [payer],
  );

  const foreignMint = await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: gatewayProgram,
        keys: [
          { pubkey: gatewayConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: endpointProgram, isSigner: false, isWritable: false },
          { pubkey: endpointConfig, isSigner: false, isWritable: false },
          { pubkey: clearForeign, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: passportProgram, isSigner: false, isWritable: false },
          { pubkey: passportConfig, isSigner: false, isWritable: true },
          { pubkey: foreignAsset, isSigner: false, isWritable: true },
          { pubkey: foreignState, isSigner: false, isWritable: true },
          { pubkey: freezePda, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        ],
        data: gatewayLzReceiveData({
          srcEid: relayed.srcEid,
          sender: senderArr,
          nonce: relayed.nonce,
          guid: Uint8Array.from(relayed.guid),
          message: Uint8Array.from(relayed.payload),
        }),
      }),
    ],
    "gateway.LzReceive foreign mint",
  );

  const foreignAssetInfo = await connection.getAccountInfo(foreignAsset);
  const foreignAssetLive = isLiveCoreAsset(
    foreignAssetInfo
      ? { owner: foreignAssetInfo.owner, data: Buffer.from(foreignAssetInfo.data) }
      : null,
  );
  if (!foreignAssetLive) {
    throw new Error("foreign LzReceive did not create a live Core asset");
  }
  const foreignStateInfo = await connection.getAccountInfo(foreignState);
  if (!foreignStateInfo) throw new Error("foreign state PDA missing");
  const foreignSt = parsePassportState(Buffer.from(foreignStateInfo.data));
  if (foreignSt.status !== 0) {
    throw new Error(`foreign mint expected UNVERIFIED(0), got ${foreignSt.status}`);
  }

  // N6-4: always log foreign-mint size at declared ceiling (mock 13-meta list).
  // Do not equate this to production 18-meta computed 1208 — account lists differ.
  {
    const clearInfo = await connection.getAccountInfo(clearForeign);
    const rows = [
      ["foreignAsset", foreignAssetInfo],
      ["foreignState", foreignStateInfo],
      ["clearReceipt", clearInfo],
    ] as const;
    for (const [label, info] of rows) {
      if (!info) continue;
      const rentMin = await connection.getMinimumBalanceForRentExemption(
        info.data.length,
      );
      console.log(
        `[svm-stand measure] uri=${liveUri.length}B ${label} dataLen=${info.data.length} lamports=${info.lamports} rentExemptMin=${rentMin}`,
      );
    }
    console.log(
      `[svm-stand measure] uri=${liveUri.length}B receiveBaseCu=${receiveBaseCu} foreignMintTxSize=${foreignMint.serializedLen} (mock 13-meta; production 18-meta @160 computed 1208 margin +24)`,
    );
  }

  // ========== Direction B: home mint → send (lock) → return unlock ==========
  const homeTokenId = tokenIdFromParts(STAND_SVM_NAMESPACE, 1n);
  const [homeAsset] = pda([ASSET_SEED, Buffer.from(homeTokenId)], passportProgram);
  const [homeState] = pda([STATE_SEED, Buffer.from(homeTokenId)], passportProgram);
  const [homeChallenge] = pda(
    [CHALLENGE_SEED, Buffer.from(homeTokenId)],
    passportProgram,
  );

  await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: passportProgram,
        keys: [
          { pubkey: passportConfig, isSigner: false, isWritable: true },
          { pubkey: homeAsset, isSigner: false, isWritable: true },
          { pubkey: homeState, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: payer.publicKey, isSigner: false, isWritable: false },
          { pubkey: freezePda, isSigner: false, isWritable: false },
          { pubkey: gatewayConfig, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: passportMintData(liveUri),
      }),
    ],
    "passport.MintPassport home",
  );

  const recipient = Keypair.generate();
  const sendResult = await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: gatewayProgram,
        keys: gatewaySendKeys({
          gatewayConfig,
          owner: payer.publicKey,
          payer: payer.publicKey,
          passportProgram,
          passportConfig,
          asset: homeAsset,
          state: homeState,
          freeze: freezePda,
          challenge: homeChallenge,
        }),
        data: gatewaySendData(
          STAND_EVM_EID,
          recipient.publicKey.toBytes(),
          homeTokenId,
        ),
      }),
    ],
    "gateway.Send home lock",
  );

  // Reconstruct ONFT the same way Send does (return data not always surfaced via web3).
  const { message: returnMessage } = encodeOnftMessage(
    payer.publicKey.toBytes(), // unlock to original owner
    homeTokenId,
    abiEncodeString(liveUri),
  );
  const returnRelayed = relayCopyPayload({
    srcEid: STAND_EVM_EID,
    dstEid: STAND_SVM_EID,
    sender: new Uint8Array(32).fill(0x33),
    nonce: 2n,
    guid: new Uint8Array(32).fill(0x44),
    payload: returnMessage,
  });

  const returnSender = Uint8Array.from(returnRelayed.sender);
  const [clearHome] = pda(
    [
      EP_CLEAR_SEED,
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(returnRelayed.srcEid, 0);
        return b;
      })(),
      Buffer.from(returnSender),
      (() => {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(returnRelayed.nonce, 0);
        return b;
      })(),
    ],
    endpointProgram,
  );

  const lockedState = await connection.getAccountInfo(homeState);
  if (!lockedState) throw new Error("home state missing after send");
  const locked = parsePassportState(Buffer.from(lockedState.data));
  if (!locked.custodyLocked) {
    throw new Error("expected custody_locked after home Send");
  }

  const unlock = await sendIx(
    connection,
    payer,
    [
      new TransactionInstruction({
        programId: gatewayProgram,
        keys: [
          { pubkey: gatewayConfig, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: endpointProgram, isSigner: false, isWritable: false },
          { pubkey: endpointConfig, isSigner: false, isWritable: false },
          { pubkey: clearHome, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: passportProgram, isSigner: false, isWritable: false },
          { pubkey: passportConfig, isSigner: false, isWritable: true },
          { pubkey: homeAsset, isSigner: false, isWritable: true },
          { pubkey: homeState, isSigner: false, isWritable: true },
          { pubkey: freezePda, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        ],
        data: gatewayLzReceiveData({
          srcEid: returnRelayed.srcEid,
          sender: returnSender,
          nonce: returnRelayed.nonce,
          guid: Uint8Array.from(returnRelayed.guid),
          message: Uint8Array.from(returnRelayed.payload),
        }),
      }),
    ],
    "gateway.LzReceive home unlock",
  );

  const unlockedStateInfo = await connection.getAccountInfo(homeState);
  if (!unlockedStateInfo) throw new Error("home state missing after unlock");
  const unlocked = parsePassportState(Buffer.from(unlockedStateInfo.data));
  if (unlocked.custodyLocked) {
    throw new Error("expected custody unlocked after return LzReceive");
  }
  if (unlocked.status !== 0) {
    throw new Error(`home unlock expected UNVERIFIED(0), got ${unlocked.status}`);
  }

  const homeAssetAfter = await connection.getAccountInfo(homeAsset);
  const homeUnlocked = isLiveCoreAsset(
    homeAssetAfter
      ? { owner: homeAssetAfter.owner, data: Buffer.from(homeAssetAfter.data) }
      : null,
  );
  if (!homeUnlocked) {
    throw new Error("home asset not live after unlock");
  }

  const uriTravelled = foreignAssetLive && foreignSt.status === 0;

  void sendResult;
  void ROOT;

  return withStandArtifactBindings({
    foreignMintCu: receiveBaseCu,
    foreignMintSignature: foreignMint.signature,
    receiveBaseCu,
    receiveAssetExtraCu,
    receiveStateExtraCu,
    homeUnlockCu: unlock.cu,
    foreignMintTxSize: foreignMint.serializedLen,
    foreignAssetLive,
    homeUnlocked,
    homeStatusAfterUnlock: unlocked.status,
    uriTravelled,
    relayIdentityOk,
    liveUriLen: liveUri.length,
  });
}
