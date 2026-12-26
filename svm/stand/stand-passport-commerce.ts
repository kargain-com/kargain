/**
 * Shared stand helpers for FixedPrice (S8-E step 5) Core + passport path.
 *
 * Extends patterns from live-roundtrip / live-verifier-flow / live-core-custody:
 * passport+gateway init, MintPassport, BindPassportProgram, AddEncumbranceSource,
 * TransferDelegate (mpl-core), encumbrance answer PDAs, Core owner / delegate reads.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  STAND_EVM_EID,
  STAND_SVM_EID,
  STAND_SVM_NAMESPACE,
} from "./constants.ts";
import { RPC_MAX_SUPPORTED_TRANSACTION_VERSION } from "../../lib/svm/rpc-max-supported-transaction-version.ts";
import {
  confirmStandSentSignature,
  sendAndConfirmStandTransaction,
  standRequestAirdropAndConfirm,
} from "./stand-tx-confirm.ts";
import { expectStandTransactionRefusal } from "./stand-tx-refusal.ts";
import { svmProgramErrorName } from "../../lib/web3/svm-program-errors.ts";
import {
  standDeployDir,
  standPayerKeypairPath,
} from "./stand-artifact-bindings.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(__dirname, "../lab/package.json"));
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  AddressLookupTableProgram,
} = require("@solana/web3.js") as typeof import("@solana/web3.js");

/** Stand send door — re-exported so live modules share one confirm path. */
export { sendAndConfirmStandTransaction as sendAndConfirmTransaction };

const ROOT = path.resolve(__dirname, "../..");
const DEPLOY = standDeployDir();

export const CORE_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
export const RPC_DEFAULT = process.env.SVM_STAND_RPC ?? "http://127.0.0.1:8899";

/** Encumbrance answer seed_prefix registered for FixedPrice (≤32 bytes). */
export const ENCUMBRANCE_SEED_PREFIX = Buffer.from("ans");

export const SEED = {
  config: Buffer.from("config"),
  asset: Buffer.from("asset"),
  state: Buffer.from("state"),
  challenge: Buffer.from("challenge"),
  freeze: Buffer.from("freeze"),
  epConfig: Buffer.from("ep_config"),
  consignConfig: Buffer.from("consign-config"),
  custody: Buffer.from("custody"),
  consignment: Buffer.from("consignment"),
  mandate: Buffer.from("mandate"),
  recall: Buffer.from("recall"),
  escrow: Buffer.from("escrow"),
  settlementNote: Buffer.from("settlement-note"),
  paymentToken: Buffer.from("payment-token"),
  passportBind: Buffer.from("passport-bind"),
  claim: Buffer.from("claim"),
  claimAta: Buffer.from("claim-ata"),
  auction: Buffer.from("auction"),
  hold: Buffer.from("hold"),
  stake: Buffer.from("stake"),
} as const;

/** PassportIx discriminants (append-only). */
export const PASSPORT_IX = {
  Initialize: 0,
  SetBridgeGateway: 1,
  MintPassport: 2,
  May: 4,
  AddEncumbranceSource: 21,
} as const;

/** FixedPriceIx — BindPassportProgram appended at 27. */
export const FP_IX = {
  InitConfig: 0,
  CreateAsset: 1,
  ApproveEscrow: 2,
  Grant: 5,
  Revoke: 6,
  OpenDirect: 7,
  OpenFromMandate: 8,
  SetPrice: 9,
  LowerFloor: 10,
  LowerCommission: 11,
  RequestRecall: 12,
  ForceRecall: 13,
  OwnerWithdraw: 14,
  AgentWithdraw: 15,
  Pause: 17,
  Unpause: 18,
  ApprovePaymentToken: 19,
  RevokePaymentToken: 20,
  Buy: 21,
  SetSettlementNote: 22,
  ConfirmExternalPayment: 23,
  ForceRecallRequestedAt: 25,
  ForceSeedPriceAccount: 26,
  BindPassportProgram: 27,
  SetGuardian: 28,
  BuyWithLimit: 29,
} as const;

/** Native SOL settlement asset is the all-zero key (ADR 0026 §e). */
export const NATIVE_SETTLEMENT_ASSET = Buffer.alloc(32);

const BUY_LIMIT_OPEN = (1n << 64n) - 1n;

/** Borsh `BuyWithLimit { token_id, settlement_asset, max_amount }`. */
export function buyWithLimitData(
  tokenId: Buffer,
  settlementAsset: Buffer,
  maxAmount: bigint | number = BUY_LIMIT_OPEN,
): Buffer {
  if (tokenId.length !== 32) {
    throw new Error("buyWithLimitData: token_id must be 32 bytes");
  }
  if (settlementAsset.length !== 32) {
    throw new Error("buyWithLimitData: settlement_asset must be 32 bytes");
  }
  return Buffer.concat([
    Buffer.from([FP_IX.BuyWithLimit]),
    tokenId,
    settlementAsset,
    encU64(maxAmount),
  ]);
}

/**
 * AscendingIx Borsh order — BindPassportProgram = 32 (after ForceAssetOwner=31).
 * Do not reuse FP_IX.BindPassportProgram for Ascending.
 */
export const ASC_IX = {
  InitConfig: 0,
  CreateAsset: 1,
  ApproveEscrow: 2,
  SetMayOpen: 3,
  SetVerified: 4,
  SetSelfEncumbrance: 5,
  Grant: 6,
  Revoke: 7,
  OpenDirect: 8,
  OpenFromMandate: 9,
  SetPrice: 10,
  OpenAscendingDirect: 11,
  OpenAscendingFromMandate: 12,
  Bid: 13,
  Settle: 14,
  ConfirmReceipt: 15,
  ReleaseFunds: 16,
  CompleteReversal: 17,
  AbandonReversal: 18,
  OpenChallenge: 19,
  WithdrawChallenge: 20,
  JudgeChallenge: 21,
  ConcludeChallenge: 22,
  ApprovePaymentToken: 23,
  RevokePaymentToken: 24,
  Pause: 25,
  Unpause: 26,
  SetChallengeBond: 27,
  WithdrawClaim: 28,
  ForceAuctionEndsAt: 29,
  ForceHoldClock: 30,
  ForceAssetOwner: 31,
  BindPassportProgram: 32,
  SetGuardian: 33,
} as const;

/** PassportIx::VerifyPassport / SetStakingProgram */
export const PASSPORT_IX_VERIFY = 11;
export const PASSPORT_IX_SET_STAKING = 10;

/** GatewayIx — Send = 1 (matches kar-gateway instruction enum). */
export const GATEWAY_IX = {
  Initialize: 0,
  Send: 1,
} as const;

/** HarnessIx — CoreAddTransferDelegate appended after SkipFreeze (25). */
export const HARNESS_IX = {
  CoreAddTransferDelegate: 26,
} as const;

export const INTENT = { LeaveChain: 0, OpenConsignment: 1 } as const;

/** PassportConfig.next_token_id offset (disc+authority+ns+eid+endpoint+deposit+staking+forfeit+gateway). */
export const NEXT_TOKEN_ID_OFFSET = 8 + 32 + 16 + 4 + 32 + 8 + 32 + 32 + 32;

export type Pk = InstanceType<typeof PublicKey>;
export type Kp = InstanceType<typeof Keypair>;
export type Conn = InstanceType<typeof Connection>;
export type Meta = { pubkey: Pk; isSigner: boolean; isWritable: boolean };

export type PassportCommerceStack = {
  passportProgram: Pk;
  gatewayProgram: Pk;
  endpointProgram: Pk;
  passportConfig: Pk;
  gatewayConfig: Pk;
  gatewayFreeze: Pk;
  /** Passport config authority (= Initialize payer). */
  passportAuthority: Kp;
};

export function loadDeployProgramId(name: string): Pk {
  const kpPath = path.join(DEPLOY, `${name}-keypair.json`);
  if (!existsSync(kpPath)) {
    throw new Error(`missing ${kpPath} — build with cargo-build-sbf`);
  }
  const secret = Uint8Array.from(JSON.parse(readFileSync(kpPath, "utf8")));
  return Keypair.fromSecretKey(secret).publicKey;
}

export function pda(programId: Pk, seeds: (Buffer | Uint8Array)[]): [Pk, number] {
  return PublicKey.findProgramAddressSync(seeds, programId);
}

export function ix(programId: Pk, keys: Meta[], data: Buffer) {
  return new TransactionInstruction({ programId, keys, data });
}

/**
 * Create a one-slot ALT and send a versioned transaction through it.
 * Used when Core passport buy metas exceed the legacy 1232-byte limit (D-28 heaviest).
 * Returns serialized legacy-equivalent size estimate before ALT and the sent vtx size.
 */
export async function sendIxWithAlt(
  conn: Conn,
  payer: Kp,
  instruction: InstanceType<typeof TransactionInstruction>,
  signers: Kp[],
): Promise<{
  signature: string;
  legacyWouldBe: number;
  versionedSize: number;
  alt: Pk;
}> {
  const slot = await conn.getSlot("confirmed");
  const [createIx, altAddress] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey,
    payer: payer.publicKey,
    recentSlot: slot - 1,
  });
  const unique = new Map<string, Pk>();
  for (const k of instruction.keys) {
    unique.set(k.pubkey.toBase58(), k.pubkey);
  }
  unique.set(instruction.programId.toBase58(), instruction.programId);
  const addresses = [...unique.values()];

  await sendAndConfirmStandTransaction(conn, new Transaction().add(createIx), [payer]);

  // extendLookupTable max ~20 addresses per ix — chunk.
  const CHUNK = 20;
  for (let i = 0; i < addresses.length; i += CHUNK) {
    const chunk = addresses.slice(i, i + CHUNK);
    const extendIx = AddressLookupTableProgram.extendLookupTable({
      payer: payer.publicKey,
      authority: payer.publicKey,
      lookupTable: altAddress,
      addresses: chunk,
    });
    await sendAndConfirmStandTransaction(conn, new Transaction().add(extendIx), [payer]);
  }
  // ALT lookups are valid only after the extend slot is rooted. Poll chain
  // slot + address count — a fixed host sleep races under long suites.
  // Wall-time budget also ends the wait if the validator stalls (not a program ts).
  const readyAfterSlot = await conn.getSlot("confirmed");
  const giveUpSlot = readyAfterSlot + 150;
  const giveUpAtMs = Date.now() + 30_000;
  let altAccount: NonNullable<
    Awaited<ReturnType<Conn["getAddressLookupTable"]>>["value"]
  > | null = null;
  for (;;) {
    const slotNow = await conn.getSlot("confirmed");
    if (slotNow > readyAfterSlot) {
      const { value } = await conn.getAddressLookupTable(altAddress);
      if (value != null && value.state.addresses.length >= addresses.length) {
        altAccount = value;
        break;
      }
    }
    if (slotNow >= giveUpSlot || Date.now() >= giveUpAtMs) {
      throw new Error(
        `ALT ${altAddress.toBase58()} not ready (need ${addresses.length} addresses after slot ${readyAfterSlot}; gave up at slot ${slotNow})`,
      );
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Measure legacy size without serializing a send (avoids 1232 throw).
  const legacyProbe = new Transaction().add(instruction);
  legacyProbe.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  legacyProbe.feePayer = payer.publicKey;
  for (const s of signers) legacyProbe.partialSign(s);
  let legacyWouldBe = 0;
  try {
    legacyWouldBe = legacyProbe.serialize({
      requireAllSignatures: true,
      verifySignatures: false,
    }).length;
  } catch {
    // Oversize — estimate from message + sigs
    legacyWouldBe = legacyProbe.serializeMessage().length + 64 * Math.max(signers.length, 1) + 1;
  }

  const latest = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: latest.blockhash,
    instructions: [instruction],
  }).compileToV0Message([altAccount]);
  const vtx = new VersionedTransaction(msg);
  vtx.sign(signers);
  const versionedSize = vtx.serialize().length;
  const signature = await conn.sendTransaction(vtx, { skipPreflight: false });
  await confirmStandSentSignature(conn, {
    signature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  });
  return { signature, legacyWouldBe, versionedSize, alt: altAddress };
}

/** Per-instruction budget row for FixedPrice LIVE table (registry N from stand). */
export type IxBudgetRow = {
  accounts: number;
  signers: number;
  writable: number;
  cu: number | null;
  legacyTx: number;
  versionedTx?: number;
};

function metaFlags(keys: Meta[]): Pick<IxBudgetRow, "accounts" | "signers" | "writable"> {
  return {
    accounts: keys.length,
    signers: keys.filter((k) => k.isSigner).length,
    writable: keys.filter((k) => k.isWritable).length,
  };
}

function probeLegacySize(
  instruction: InstanceType<typeof TransactionInstruction>,
  payer: Kp,
  signers: Kp[],
  blockhash: string,
): number {
  const legacyProbe = new Transaction().add(instruction);
  legacyProbe.recentBlockhash = blockhash;
  legacyProbe.feePayer = payer.publicKey;
  for (const s of signers) legacyProbe.partialSign(s);
  try {
    return legacyProbe.serialize({
      requireAllSignatures: true,
      verifySignatures: false,
    }).length;
  } catch {
    return legacyProbe.serializeMessage().length + 64 * Math.max(signers.length, 1) + 1;
  }
}

/**
 * Send one instruction and record metas / CU / tx size.
 * When legacy would exceed 1232 B, uses ALT path and records versioned size.
 */
export async function sendAndMeasure(
  conn: Conn,
  payer: Kp,
  instruction: InstanceType<typeof TransactionInstruction>,
  signers: Kp[],
): Promise<IxBudgetRow> {
  const flags = metaFlags(instruction.keys as Meta[]);
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const legacyTx = probeLegacySize(instruction, payer, signers, blockhash);

  if (legacyTx > 1232) {
    const alt = await sendIxWithAlt(conn, payer, instruction, signers);
    const parsed = await conn.getParsedTransaction(alt.signature, {
      maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
      commitment: "confirmed",
    });
    const cu =
      parsed?.meta?.computeUnitsConsumed != null
        ? Number(parsed.meta.computeUnitsConsumed)
        : null;
    return {
      ...flags,
      cu,
      legacyTx: alt.legacyWouldBe,
      versionedTx: alt.versionedSize,
    };
  }

  const tx = new Transaction().add(instruction);
  tx.feePayer = payer.publicKey;
  // Fee payer must sign — callers may pass only the instruction's business signers.
  const sendSigners = signers.some((s) => s.publicKey.equals(payer.publicKey))
    ? signers
    : [...signers, payer];
  const sig = await sendAndConfirmStandTransaction(conn, tx, sendSigners, {
    commitment: "confirmed",
  }).catch(async (err: unknown) => {
    const logs =
      err && typeof err === "object" && "logs" in err
        ? (err as { logs?: string[] }).logs
        : undefined;
    if (logs?.length) {
      console.error("[sendAndMeasure] tx logs:\n" + logs.join("\n"));
    }
    throw err;
  });
  const parsed = await conn.getParsedTransaction(sig, {
    maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
    commitment: "confirmed",
  });
  const cu =
    parsed?.meta?.computeUnitsConsumed != null
      ? Number(parsed.meta.computeUnitsConsumed)
      : null;
  return { ...flags, cu, legacyTx };
}

export function encU16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
}
export function encU32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}
export function encU64(n: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}
export function encI64(n: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n), 0);
  return b;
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

export function encodeString(s: string): Buffer {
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

export async function airdrop(conn: Conn, kp: Kp, sol = 20) {
  await standRequestAirdropAndConfirm(conn, kp.publicKey, sol * 1e9);
}

export function customErrCode(e: unknown): number | null {
  const msg = e instanceof Error ? e.message : String(e);
  const m = msg.match(/custom program error: (0x[0-9a-fA-F]+|\d+)/);
  if (!m) return null;
  const raw = m[1]!;
  return raw.startsWith("0x") ? parseInt(raw, 16) : parseInt(raw, 10);
}

/** Thin wrapper → stand-tx-refusal custom-by-name; returns the ordinal for callers. */
export async function expectCustom(
  conn: Conn,
  tx: InstanceType<typeof Transaction>,
  signers: Kp[],
  code: number,
): Promise<number> {
  const name = svmProgramErrorName(code);
  assert.ok(name != null, `unmapped custom ordinal ${code}`);
  const observed = await expectStandTransactionRefusal({
    conn,
    transaction: tx,
    signers,
    expected: { kind: "custom", name },
  });
  assert.ok(
    observed.kind === "custom",
    `expected attributed custom ordinal ${code}, got ${observed.kind}${
      observed.kind === "custom_unattributed"
        ? ` program=${observed.failingProgram ?? "null"}`
        : ""
    }`,
  );
  assert.equal(observed.ordinal, code);
  return observed.ordinal;
}

/** Thin wrapper → stand-tx-refusal native AccountAlreadyInitialized. */
export async function expectAccountAlreadyInitialized(
  conn: Conn,
  tx: InstanceType<typeof Transaction>,
  signers: Kp[],
): Promise<"AccountAlreadyInitialized"> {
  await expectStandTransactionRefusal({
    conn,
    transaction: tx,
    signers,
    expected: { kind: "native", name: "AccountAlreadyInitialized" },
  });
  return "AccountAlreadyInitialized";
}

/** Core BaseAssetV1 owner. */
export function coreOwner(data: Buffer): Pk {
  return new PublicKey(data.subarray(1, 33));
}

const PLUGIN_TRANSFER_DELEGATE = 3;
const PLUGIN_PERMANENT_FREEZE = 5;
const AUTH_OWNER = 1;
const AUTH_ADDRESS = 3;

/** Walk Core plugin registry; PermanentFreezeDelegate authority + frozen flag. */
export function permanentFreezePlugin(data: Buffer): {
  authority: Pk | null;
  frozen: boolean;
} {
  let i = 1;
  i += 32;
  const ua = data[i++]!;
  if (ua === 1 || ua === 2) i += 32;
  const nameLen = data.readUInt32LE(i);
  i += 4 + nameLen;
  const uriLen = data.readUInt32LE(i);
  i += 4 + uriLen;
  const seq = data[i++]!;
  if (seq === 1) i += 8;
  if (data[i] !== 3) return { authority: null, frozen: false };
  i += 1;
  const registryOffset = Number(data.readBigUInt64LE(i));
  i = registryOffset;
  if (data[i] !== 4) return { authority: null, frozen: false };
  i += 1;
  const n = data.readUInt32LE(i);
  i += 4;
  for (let r = 0; r < n; r++) {
    const pluginType = data[i++]!;
    const authDisc = data[i++]!;
    let addr: Pk | null = null;
    if (authDisc === AUTH_ADDRESS) {
      addr = new PublicKey(data.subarray(i, i + 32));
      i += 32;
    }
    const offset = Number(data.readBigUInt64LE(i));
    i += 8;
    if (pluginType === PLUGIN_PERMANENT_FREEZE) {
      const frozen =
        data[offset] === PLUGIN_PERMANENT_FREEZE && data[offset + 1]! !== 0;
      return {
        authority: authDisc === AUTH_ADDRESS ? addr : null,
        frozen,
      };
    }
  }
  return { authority: null, frozen: false };
}

/** Walk Core plugin registry; true when PermanentFreezeDelegate.frozen. */
export function isPermanentlyFrozen(data: Buffer): boolean {
  return permanentFreezePlugin(data).frozen;
}

/** Whether TransferDelegate plugin exists with Address authority == expected. */
export function hasTransferDelegateAddress(data: Buffer, expected: Pk): boolean {
  let i = 1;
  i += 32;
  const ua = data[i++]!;
  if (ua === 1 || ua === 2) i += 32;
  const nameLen = data.readUInt32LE(i);
  i += 4 + nameLen;
  const uriLen = data.readUInt32LE(i);
  i += 4 + uriLen;
  const seq = data[i++]!;
  if (seq === 1) i += 8;
  if (data[i] !== 3) return false;
  i += 1;
  const registryOffset = Number(data.readBigUInt64LE(i));
  i = registryOffset;
  if (data[i] !== 4) return false;
  i += 1;
  const n = data.readUInt32LE(i);
  i += 4;
  for (let r = 0; r < n; r++) {
    const pluginType = data[i++]!;
    const authDisc = data[i++]!;
    let addr: Pk | null = null;
    if (authDisc === AUTH_ADDRESS) {
      addr = new PublicKey(data.subarray(i, i + 32));
      i += 32;
    }
    i += 8;
    if (pluginType === PLUGIN_TRANSFER_DELEGATE && authDisc === AUTH_ADDRESS && addr) {
      if (addr.equals(expected)) return true;
    }
    if (pluginType === PLUGIN_TRANSFER_DELEGATE && authDisc === AUTH_OWNER) {
      return false;
    }
  }
  return false;
}

/** EncumbranceAnswer Borsh SPACE (disc+token+intent+allowed+funder). */
export const ENCUMBRANCE_ANSWER_SPACE = 74;

/** EncumbranceAnswer.allowed at offset disc(8)+token(32)+intent(1). */
export function readAnswerAllowed(data: Buffer): boolean {
  return data[8 + 32 + 1]! !== 0;
}

export function answerPdas(
  modeProgram: Pk,
  tokenId: Buffer,
  seedPrefix: Buffer = ENCUMBRANCE_SEED_PREFIX,
): { leave: Pk; open: Pk } {
  const [leave] = pda(modeProgram, [seedPrefix, tokenId, Buffer.from([INTENT.LeaveChain])]);
  const [open] = pda(modeProgram, [seedPrefix, tokenId, Buffer.from([INTENT.OpenConsignment])]);
  return { leave, open };
}

/** True when account is absent or empty under system (passport may → Uninitialised). */
export function answerAccountIsAbsent(
  info: { lamports: number; data: Buffer; owner: Pk } | null,
): boolean {
  if (info == null) return true;
  if (info.data.length === 0) return true;
  return info.owner.equals(SystemProgram.programId) && info.data.length === 0;
}

/** Both intent PDAs must be absent after close_obligation. */
export async function assertAnswersClosed(
  conn: InstanceType<typeof Connection>,
  leave: Pk,
  open: Pk,
  label: string,
): Promise<void> {
  const leaveInfo = await conn.getAccountInfo(leave);
  const openInfo = await conn.getAccountInfo(open);
  assert.ok(answerAccountIsAbsent(leaveInfo), `${label}: leave answer must be absent`);
  assert.ok(answerAccountIsAbsent(openInfo), `${label}: open answer must be absent`);
}

/** Both intent PDAs must exist with EncumbranceAnswer SPACE after open_obligation. */
export async function assertAnswersOpen(
  conn: InstanceType<typeof Connection>,
  leave: Pk,
  open: Pk,
  modeProgram: Pk,
  label: string,
): Promise<void> {
  const leaveInfo = await conn.getAccountInfo(leave);
  const openInfo = await conn.getAccountInfo(open);
  assert.ok(leaveInfo, `${label}: leave answer missing`);
  assert.ok(openInfo, `${label}: open answer missing`);
  assert.equal(leaveInfo!.owner.toBase58(), modeProgram.toBase58(), `${label}: leave owner`);
  assert.equal(openInfo!.owner.toBase58(), modeProgram.toBase58(), `${label}: open owner`);
  assert.equal(leaveInfo!.data.length, ENCUMBRANCE_ANSWER_SPACE, `${label}: leave SPACE`);
  assert.equal(openInfo!.data.length, ENCUMBRANCE_ANSWER_SPACE, `${label}: open SPACE`);
  assert.equal(readAnswerAllowed(leaveInfo!.data as Buffer), false, `${label}: leave allowed`);
  assert.equal(readAnswerAllowed(openInfo!.data as Buffer), false, `${label}: open allowed`);
}

/**
 * Stand deployer key — {@link standPayerKeypairPath}. Passport config authority
 * on a shared validator is this key; random payers cannot AddEncumbranceSource.
 */
export function loadStandDeployerKeypair(): Kp {
  const p = standPayerKeypairPath();
  const raw = JSON.parse(readFileSync(p, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

/**
 * Ensure passport + mock endpoint + gateway are initialised (idempotent).
 * Always uses the stand deployer as passport authority (must match Initialize).
 */
export async function ensurePassportCommerceStack(
  conn: Conn,
): Promise<PassportCommerceStack> {
  const passportAuthority = loadStandDeployerKeypair();
  const bal = await conn.getBalance(passportAuthority.publicKey);
  if (bal < 2_000_000_000) {
    await standRequestAirdropAndConfirm(
      conn,
      passportAuthority.publicKey,
      5_000_000_000,
    );
  }

  const passportProgram = loadDeployProgramId("kar_passport");
  const gatewayProgram = loadDeployProgramId("kar_gateway");
  const endpointProgram = loadDeployProgramId("mock_endpoint");
  const stakingProgram = loadDeployProgramId("mock_staking");

  const [passportConfig] = pda(passportProgram, [SEED.config]);
  const [gatewayConfig] = pda(gatewayProgram, [SEED.config]);
  const [gatewayFreeze] = pda(gatewayProgram, [SEED.freeze]);
  const [endpointConfig] = pda(endpointProgram, [SEED.epConfig]);

  if (!(await conn.getAccountInfo(endpointConfig))) {
    await sendAndConfirmStandTransaction(
      conn,
      new Transaction().add(
        ix(
          endpointProgram,
          [
            { pubkey: endpointConfig, isSigner: false, isWritable: true },
            { pubkey: passportAuthority.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.from([0]),
        ),
      ),
      [passportAuthority],
    );
  }

  if (!(await conn.getAccountInfo(passportConfig))) {
    await sendAndConfirmStandTransaction(
      conn,
      new Transaction().add(
        ix(
          passportProgram,
          [
            { pubkey: passportConfig, isSigner: false, isWritable: true },
            { pubkey: passportAuthority.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([
            Buffer.from([PASSPORT_IX.Initialize]),
            encodeU128Le(STAND_SVM_NAMESPACE),
            encU32(STAND_SVM_EID),
            endpointProgram.toBuffer(),
            encU64(1_000_000n),
            stakingProgram.toBuffer(),
            passportAuthority.publicKey.toBuffer(),
          ]),
        ),
      ),
      [passportAuthority],
    );
  }

  if (!(await conn.getAccountInfo(gatewayConfig))) {
    await sendAndConfirmStandTransaction(
      conn,
      new Transaction().add(
        ix(
          gatewayProgram,
          [
            { pubkey: gatewayConfig, isSigner: false, isWritable: true },
            { pubkey: passportAuthority.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([
            Buffer.from([0]),
            encU32(STAND_SVM_EID),
            endpointProgram.toBuffer(),
            passportProgram.toBuffer(),
            encodeU128Le(STAND_SVM_NAMESPACE),
          ]),
        ),
      ),
      [passportAuthority],
    );
  }

  // SetBridgeGateway if still zero.
  // Offset = disc+authority+namespace+eid+endpoint+dispute+staking → bridge_gateway
  // (NOT +32 into forfeit_recipient — that skipped bind when forfeit was authority).
  {
    const cfg = (await conn.getAccountInfo(passportConfig))!.data as Buffer;
    const gwOff = 8 + 32 + 16 + 4 + 32 + 8 + 32;
    const gw = new PublicKey(cfg.subarray(gwOff, gwOff + 32));
    if (gw.equals(PublicKey.default)) {
      await sendAndConfirmStandTransaction(
        conn,
        new Transaction().add(
          ix(
            passportProgram,
            [
              { pubkey: passportConfig, isSigner: false, isWritable: true },
              { pubkey: passportAuthority.publicKey, isSigner: true, isWritable: false },
            ],
            Buffer.concat([
              Buffer.from([PASSPORT_IX.SetBridgeGateway]),
              gatewayConfig.toBuffer(),
            ]),
          ),
        ),
        [passportAuthority],
      );
    }
  }

  return {
    passportProgram,
    gatewayProgram,
    endpointProgram,
    passportConfig,
    gatewayConfig,
    gatewayFreeze,
    passportAuthority,
  };
}

/** Register FixedPrice as encumbrance source (idempotent by SourceAlreadyRegistered). */
export async function addEncumbranceSource(
  conn: Conn,
  stack: PassportCommerceStack,
  sourceProgram: Pk,
  seedPrefix: Buffer = ENCUMBRANCE_SEED_PREFIX,
): Promise<void> {
  try {
    await sendAndConfirmStandTransaction(
      conn,
      new Transaction().add(
        ix(
          stack.passportProgram,
          [
            { pubkey: stack.passportConfig, isSigner: false, isWritable: true },
            { pubkey: stack.passportAuthority.publicKey, isSigner: true, isWritable: false },
            { pubkey: stack.passportAuthority.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          Buffer.concat([
            Buffer.from([PASSPORT_IX.AddEncumbranceSource]),
            sourceProgram.toBuffer(),
            encodeVecU8(seedPrefix),
          ]),
        ),
      ),
      [stack.passportAuthority],
    );
  } catch (e) {
    const code = customErrCode(e);
    // SourceAlreadyRegistered = 17 — tolerate re-run on shared validator
    if (code !== 17) throw e;
  }
}

export async function bindPassportProgram(
  conn: Conn,
  modeProgram: Pk,
  configPda: Pk,
  authority: Kp,
  payer: Kp,
  passportProgram: Pk,
  opts?: { force?: boolean; bindDisc?: number },
): Promise<Pk> {
  const [binding] = pda(modeProgram, [SEED.passportBind]);
  if (!opts?.force && (await conn.getAccountInfo(binding))) return binding;
  const disc = opts?.bindDisc ?? FP_IX.BindPassportProgram;
  await sendAndConfirmStandTransaction(
    conn,
    new Transaction().add(
      bindPassportProgramIx(
        modeProgram,
        configPda,
        authority.publicKey,
        payer.publicKey,
        passportProgram,
        binding,
        disc,
      ),
    ),
    [authority, payer],
  );
  return binding;
}

/**
 * Bind ix without early-return — for rebind → AccountAlreadyInitialized.
 * `bindDisc` defaults to FixedPrice (27); Ascending must pass ASC_IX.BindPassportProgram (32).
 */
export function bindPassportProgramIx(
  modeProgram: Pk,
  configPda: Pk,
  authority: Pk,
  payer: Pk,
  passportProgram: Pk,
  binding: Pk,
  bindDisc: number = FP_IX.BindPassportProgram,
) {
  return ix(
    modeProgram,
    [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: binding, isSigner: false, isWritable: true },
      { pubkey: passportProgram, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer, isSigner: true, isWritable: true },
    ],
    Buffer.from([bindDisc]),
  );
}

/** Point passport config at real kar_pro_staking (VerifyPassport). Idempotent overwrite. */
export async function setPassportStakingProgram(
  conn: Conn,
  stack: PassportCommerceStack,
  stakingProgram: Pk,
): Promise<void> {
  await sendAndConfirmStandTransaction(
    conn,
    new Transaction().add(
      ix(
        stack.passportProgram,
        [
          { pubkey: stack.passportConfig, isSigner: false, isWritable: true },
          { pubkey: stack.passportAuthority.publicKey, isSigner: true, isWritable: false },
        ],
        Buffer.concat([
          Buffer.from([PASSPORT_IX_SET_STAKING]),
          stakingProgram.toBuffer(),
        ]),
      ),
    ),
    [stack.passportAuthority],
  );
}

/** Active verifier verifies a Core passport → status Verified. */
export async function verifyPassportAsset(
  conn: Conn,
  stack: PassportCommerceStack,
  verifier: Kp,
  stakePda: Pk,
  tokenId: Buffer,
  asset: Pk,
  state: Pk,
): Promise<void> {
  await sendAndConfirmStandTransaction(
    conn,
    new Transaction().add(
      ix(
        stack.passportProgram,
        [
          { pubkey: stack.passportConfig, isSigner: false, isWritable: false },
          { pubkey: asset, isSigner: false, isWritable: false },
          { pubkey: state, isSigner: false, isWritable: true },
          { pubkey: stakePda, isSigner: false, isWritable: false },
          { pubkey: verifier.publicKey, isSigner: true, isWritable: false },
        ],
        Buffer.concat([Buffer.from([PASSPORT_IX_VERIFY]), tokenId]),
      ),
    ),
    [verifier],
  );
}

/** PassportState.status at disc(8)+token(32) — 1 = Verified. */
export function passportStateStatus(data: Buffer): number {
  return data[8 + 32]!;
}

/**
 * Borsh GatewayIx::Send data (disc 1).
 * Matches live-roundtrip / production encode — sole stand owner of this layout.
 */
export function gatewaySendData(
  dstEid: number,
  to: Uint8Array,
  tokenId: Uint8Array,
  nativeFee = 0n,
): Buffer {
  const eid = Buffer.alloc(4);
  eid.writeUInt32LE(dstEid, 0);
  const fee = Buffer.alloc(8);
  fee.writeBigUInt64LE(nativeFee, 0);
  const emptyOptions = Buffer.alloc(4);
  emptyOptions.writeUInt32LE(0, 0);
  return Buffer.concat([
    Buffer.from([GATEWAY_IX.Send]),
    eid,
    Buffer.from(to),
    Buffer.from(tokenId),
    fee,
    emptyOptions,
  ]);
}

/** PassportState.custody_locked — disc(8)+token(32)+status(1)+verifier(32)+verified_at(8). */
export function passportStateCustodyLocked(data: Buffer): boolean {
  return data[81]! !== 0;
}

/**
 * Build gateway.Send instruction metas:
 * config · owner · payer · passport · passport_config · asset · state · freeze ·
 * core · system · challenge · answer[0..N]
 */
export function gatewaySendKeys(args: {
  gatewayConfig: Pk;
  owner: Pk;
  payer: Pk;
  passportProgram: Pk;
  passportConfig: Pk;
  asset: Pk;
  state: Pk;
  freeze: Pk;
  challenge: Pk;
  /** LeaveChain answer accounts — one per passport encumbrance registry entry. */
  mayAnswers?: Pk[];
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.gatewayConfig, isSigner: false, isWritable: true },
    { pubkey: args.owner, isSigner: true, isWritable: true },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: args.passportProgram, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: true },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.state, isSigner: false, isWritable: true },
    { pubkey: args.freeze, isSigner: false, isWritable: false },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.challenge, isSigner: false, isWritable: false },
  ];
  for (const a of args.mayAnswers ?? []) {
    keys.push({ pubkey: a, isSigner: false, isWritable: false });
  }
  return keys;
}

/**
 * Real gateway.Send (mock endpoint) — may(LeaveChain) + home debit + custody lock + freeze.
 * Returns null on success; custom error code on refusal.
 */
export async function tryGatewaySend(
  conn: Conn,
  stack: PassportCommerceStack,
  owner: Kp,
  payer: Kp,
  args: {
    tokenId: Buffer;
    asset: Pk;
    state: Pk;
    challenge: Pk;
    to?: Uint8Array;
    dstEid?: number;
    mayAnswers?: Pk[];
  },
): Promise<number | null> {
  const tid = Buffer.from(args.tokenId);
  if (tid.length !== 32) throw new Error("tokenId must be 32 bytes");
  const to = args.to ?? Keypair.generate().publicKey.toBytes();
  const dstEid = args.dstEid ?? STAND_EVM_EID;
  const tx = new Transaction().add(
    ix(
      stack.gatewayProgram,
      gatewaySendKeys({
        gatewayConfig: stack.gatewayConfig,
        owner: owner.publicKey,
        payer: payer.publicKey,
        passportProgram: stack.passportProgram,
        passportConfig: stack.passportConfig,
        asset: args.asset,
        state: args.state,
        freeze: stack.gatewayFreeze,
        challenge: args.challenge,
        mayAnswers: args.mayAnswers,
      }),
      gatewaySendData(dstEid, to, tid),
    ),
  );
  try {
    const signers = owner.publicKey.equals(payer.publicKey) ? [owner] : [owner, payer];
    await sendAndConfirmStandTransaction(conn, tx, signers, { commitment: "confirmed" });
    return null;
  } catch (e) {
    return customErrCode(e);
  }
}

export async function mintPassportAsset(
  conn: Conn,
  stack: PassportCommerceStack,
  payer: Kp,
  owner: Pk,
  uri = "ar://fp-stand-core",
): Promise<{ tokenId: Buffer; asset: Pk; state: Pk; challenge: Pk }> {
  const cfgInfo = await conn.getAccountInfo(stack.passportConfig);
  if (!cfgInfo) throw new Error("passport config missing");
  const tokenId = Buffer.from(
    (cfgInfo.data as Buffer).subarray(NEXT_TOKEN_ID_OFFSET, NEXT_TOKEN_ID_OFFSET + 32),
  );
  const [asset] = pda(stack.passportProgram, [SEED.asset, tokenId]);
  const [state] = pda(stack.passportProgram, [SEED.state, tokenId]);
  const [challenge] = pda(stack.passportProgram, [SEED.challenge, tokenId]);

  await sendAndConfirmStandTransaction(
    conn,
    new Transaction().add(
      ix(
        stack.passportProgram,
        [
          { pubkey: stack.passportConfig, isSigner: false, isWritable: true },
          { pubkey: asset, isSigner: false, isWritable: true },
          { pubkey: state, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: owner, isSigner: false, isWritable: false },
          { pubkey: stack.gatewayFreeze, isSigner: false, isWritable: false },
          { pubkey: stack.gatewayConfig, isSigner: false, isWritable: false },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        Buffer.concat([Buffer.from([PASSPORT_IX.MintPassport]), encodeString(uri)]),
      ),
    ),
    [payer],
  );
  return { tokenId, asset, state, challenge };
}

/** Owner attaches TransferDelegate → custody via harness Core AddPlugin CPI. */
export async function addTransferDelegateToCustody(
  conn: Conn,
  owner: Kp,
  payer: Kp,
  asset: Pk,
  custody: Pk,
): Promise<void> {
  const harness = loadDeployProgramId("consignment_harness");
  await sendAndConfirmStandTransaction(
    conn,
    new Transaction().add(
      ix(
        harness,
        [
          { pubkey: owner.publicKey, isSigner: true, isWritable: false },
          { pubkey: asset, isSigner: false, isWritable: true },
          { pubkey: custody, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: CORE_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        Buffer.from([HARNESS_IX.CoreAddTransferDelegate]),
      ),
    ),
    [owner, payer],
  );
}

/**
 * May LeaveChain via PassportIx::May.
 * Returns null on success (allowed); custom error code on refusal.
 */
export async function tryMayLeaveChain(
  conn: Conn,
  stack: PassportCommerceStack,
  payer: Kp,
  tokenId: Buffer,
  asset: Pk,
  challenge: Pk,
  modeProgram: Pk,
  seedPrefix: Buffer = ENCUMBRANCE_SEED_PREFIX,
): Promise<number | null> {
  const [answerLeave] = pda(modeProgram, [
    seedPrefix,
    tokenId,
    Buffer.from([INTENT.LeaveChain]),
  ]);
  const tx = new Transaction().add(
    ix(
      stack.passportProgram,
      [
        { pubkey: stack.passportConfig, isSigner: false, isWritable: false },
        { pubkey: asset, isSigner: false, isWritable: false },
        { pubkey: challenge, isSigner: false, isWritable: false },
        { pubkey: answerLeave, isSigner: false, isWritable: false },
      ],
      Buffer.concat([
        Buffer.from([PASSPORT_IX.May]),
        tokenId,
        Buffer.from([INTENT.LeaveChain]),
      ]),
    ),
  );
  try {
    await sendAndConfirmStandTransaction(conn, tx, [payer], { commitment: "confirmed" });
    return null;
  } catch (e) {
    return customErrCode(e);
  }
}

/** OpenDirect account metas (native or SPL). paymentTok after config when SPL. */
export function openDirectKeys(args: {
  seller: Pk;
  config: Pk;
  paymentTok?: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  challenge: Pk;
  mayAnswerOpen: Pk;
  consign: Pk;
  custody: Pk;
  payer: Pk;
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.seller, isSigner: true, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
  ];
  if (args.paymentTok) {
    keys.push({ pubkey: args.paymentTok, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.challenge, isSigner: false, isWritable: false },
    { pubkey: args.mayAnswerOpen, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
  );
  return keys;
}

/** Append answer_leave + answer_open after CORE_ID in open keys. */
export function withOpenAnswers(keys: Meta[], leave: Pk, open: Pk): Meta[] {
  return [
    ...keys,
    { pubkey: leave, isSigner: false, isWritable: true },
    { pubkey: open, isSigner: false, isWritable: true },
  ];
}

/** Append answer PDAs + recorded funder for close / hold-clear paths. */
export function withCloseAnswers(
  keys: Meta[],
  leave: Pk,
  open: Pk,
  funder: Pk,
): Meta[] {
  return [
    ...keys,
    { pubkey: leave, isSigner: false, isWritable: true },
    { pubkey: open, isSigner: false, isWritable: true },
    { pubkey: funder, isSigner: false, isWritable: true },
  ];
}

export function grantKeys(args: {
  owner: Pk;
  binding: Pk;
  asset: Pk;
  mandate: Pk;
  consign: Pk;
  custody: Pk;
  payer: Pk;
}): Meta[] {
  return [
    { pubkey: args.owner, isSigner: true, isWritable: false },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: false },
    { pubkey: args.mandate, isSigner: false, isWritable: true },
    { pubkey: args.consign, isSigner: false, isWritable: false },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
  ];
}

export function openFromMandateKeys(args: {
  agent: Pk;
  config: Pk;
  mandate: Pk;
  paymentTok?: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  challenge: Pk;
  mayAnswerOpen: Pk;
  consign: Pk;
  custody: Pk;
  payer: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.agent, isSigner: true, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.mandate, isSigner: false, isWritable: false },
  ];
  if (args.paymentTok) {
    keys.push({ pubkey: args.paymentTok, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.challenge, isSigner: false, isWritable: false },
    { pubkey: args.mayAnswerOpen, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
  );
  return keys;
}

/** Buy head metas through answer_open (native or before fiat/SPL tail). */
export function buyHeadKeys(args: {
  buyer: Pk;
  config: Pk;
  consign: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  custody: Pk;
  platform: Pk;
  seller: Pk;
  agent: Pk;
  recall: Pk;
  payer: Pk;
  escrow: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.buyer, isSigner: true, isWritable: true },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: args.platform, isSigner: false, isWritable: true },
    { pubkey: args.seller, isSigner: false, isWritable: true },
    { pubkey: args.agent, isSigner: false, isWritable: true },
    { pubkey: args.recall, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: args.escrow, isSigner: false, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}

export function confirmExternalKeys(args: {
  caller: Pk;
  consign: Pk;
  note: Pk;
  recall: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  custody: Pk;
  buyer: Pk;
  payer: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.caller, isSigner: true, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.note, isSigner: false, isWritable: true },
    { pubkey: args.recall, isSigner: false, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: args.buyer, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}

// ---- Ascending Core passport account metas (S8-E step 6) ----

/**
 * OpenAscendingDirect metas (native or SPL).
 * Order: seller · config · [payment] · binding · passport_config · asset · challenge ·
 * mayAnswers[N] (registry-ordered OpenConsignment) · passport_state · consign · custody ·
 * system · payer · core · stake · staking_program · auction
 * (answers created at Settle, not at open — EVM Ascending may)
 *
 * When FixedPrice then Ascending are both registered (live stand suite), N=2.
 */
export function openAscendingDirectKeys(args: {
  seller: Pk;
  config: Pk;
  paymentTok?: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  /** Passport challenge PDA (may). */
  passportChallenge: Pk;
  /** Registry-ordered OpenConsignment may-answer PDAs (length = registry N). */
  mayAnswers: Pk[];
  passportState: Pk;
  consign: Pk;
  custody: Pk;
  payer: Pk;
  stake: Pk;
  stakingProgram: Pk;
  auction: Pk;
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.seller, isSigner: true, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
  ];
  if (args.paymentTok) {
    keys.push({ pubkey: args.paymentTok, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.passportChallenge, isSigner: false, isWritable: false },
  );
  for (const a of args.mayAnswers) {
    keys.push({ pubkey: a, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.passportState, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.stake, isSigner: false, isWritable: false },
    { pubkey: args.stakingProgram, isSigner: false, isWritable: false },
    { pubkey: args.auction, isSigner: false, isWritable: true },
  );
  return keys;
}

/**
 * OpenAscendingFromMandate metas.
 * Order: agent · config · mandate · [payment] · binding · passport_config · asset ·
 * challenge · mayAnswers[N] · passport_state · consign · custody · system · payer ·
 * core · stake · staking_program · auction
 *
 * When FixedPrice then Ascending are both registered (live stand suite), N=2.
 */
export function openAscendingFromMandateKeys(args: {
  agent: Pk;
  config: Pk;
  mandate: Pk;
  paymentTok?: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  passportChallenge: Pk;
  /** Registry-ordered OpenConsignment may-answer PDAs (length = registry N). */
  mayAnswers: Pk[];
  passportState: Pk;
  consign: Pk;
  custody: Pk;
  payer: Pk;
  stake: Pk;
  stakingProgram: Pk;
  auction: Pk;
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.agent, isSigner: true, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.mandate, isSigner: false, isWritable: false },
  ];
  if (args.paymentTok) {
    keys.push({ pubkey: args.paymentTok, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.passportChallenge, isSigner: false, isWritable: false },
  );
  for (const a of args.mayAnswers) {
    keys.push({ pubkey: a, isSigner: false, isWritable: false });
  }
  keys.push(
    { pubkey: args.passportState, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.stake, isSigner: false, isWritable: false },
    { pubkey: args.stakingProgram, isSigner: false, isWritable: false },
    { pubkey: args.auction, isSigner: false, isWritable: true },
  );
  return keys;
}

/** Settle metas (native). Append escrowAta when SPL. */
export function settleAscendingKeys(args: {
  caller: Pk;
  consign: Pk;
  auction: Pk;
  hold: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  custody: Pk;
  buyer: Pk;
  escrow: Pk;
  payer: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  escrowAta?: Pk;
}): Meta[] {
  const keys: Meta[] = [
    { pubkey: args.caller, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: false },
    { pubkey: args.auction, isSigner: false, isWritable: true },
    { pubkey: args.hold, isSigner: false, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.custody, isSigner: false, isWritable: false },
    { pubkey: args.buyer, isSigner: false, isWritable: true },
    { pubkey: args.escrow, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
  ];
  if (args.escrowAta) {
    keys.push({ pubkey: args.escrowAta, isSigner: false, isWritable: false });
  }
  return keys;
}

/** ConfirmReceipt / ReleaseFunds metas — binding + answers after payer; SPL at end. */
export function holdExitAscendingKeys(args: {
  buyerOrCaller: Pk;
  buyerIsSigner: boolean;
  config: Pk;
  consign: Pk;
  hold: Pk;
  /** Mode challenge PDA. */
  modeChallenge: Pk;
  escrow: Pk;
  platform: Pk;
  seller: Pk;
  agent: Pk;
  payer: Pk;
  binding: Pk;
  passportConfig: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.buyerOrCaller, isSigner: args.buyerIsSigner, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.hold, isSigner: false, isWritable: true },
    { pubkey: args.modeChallenge, isSigner: false, isWritable: false },
    { pubkey: args.escrow, isSigner: false, isWritable: true },
    { pubkey: args.platform, isSigner: false, isWritable: true },
    { pubkey: args.seller, isSigner: false, isWritable: true },
    { pubkey: args.agent, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}

/** CompleteReversal metas (native). SPL legs append after answer_open. */
export function completeReversalAscendingKeys(args: {
  buyer: Pk;
  config: Pk;
  consign: Pk;
  hold: Pk;
  binding: Pk;
  passportConfig: Pk;
  asset: Pk;
  seller: Pk;
  escrow: Pk;
  payer: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.buyer, isSigner: true, isWritable: true },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.hold, isSigner: false, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.asset, isSigner: false, isWritable: true },
    { pubkey: args.seller, isSigner: false, isWritable: false },
    { pubkey: args.escrow, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: CORE_ID, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}

/** AbandonReversal metas (binding + answers after payer). */
export function abandonReversalAscendingKeys(args: {
  caller: Pk;
  config: Pk;
  consign: Pk;
  hold: Pk;
  escrow: Pk;
  platform: Pk;
  seller: Pk;
  agent: Pk;
  payer: Pk;
  binding: Pk;
  passportConfig: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.caller, isSigner: false, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.hold, isSigner: false, isWritable: true },
    { pubkey: args.escrow, isSigner: false, isWritable: true },
    { pubkey: args.platform, isSigner: false, isWritable: true },
    { pubkey: args.seller, isSigner: false, isWritable: true },
    { pubkey: args.agent, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}

/**
 * JudgeChallenge metas — stake/staking after bond_recipient; binding+answers after payer.
 * Rejected path writes answers true (hold-clear) via Rust — stand only supplies metas.
 */
export function judgeChallengeAscendingKeys(args: {
  judge: Pk;
  config: Pk;
  consign: Pk;
  hold: Pk;
  modeChallenge: Pk;
  bondRecipient: Pk;
  stake: Pk;
  stakingProgram: Pk;
  escrow: Pk;
  platform: Pk;
  seller: Pk;
  agent: Pk;
  payer: Pk;
  binding: Pk;
  passportConfig: Pk;
  answerLeave: Pk;
  answerOpen: Pk;
  answerFunder: Pk;
}): Meta[] {
  return [
    { pubkey: args.judge, isSigner: true, isWritable: false },
    { pubkey: args.config, isSigner: false, isWritable: false },
    { pubkey: args.consign, isSigner: false, isWritable: true },
    { pubkey: args.hold, isSigner: false, isWritable: true },
    { pubkey: args.modeChallenge, isSigner: false, isWritable: true },
    { pubkey: args.bondRecipient, isSigner: false, isWritable: true },
    { pubkey: args.stake, isSigner: false, isWritable: false },
    { pubkey: args.stakingProgram, isSigner: false, isWritable: false },
    { pubkey: args.escrow, isSigner: false, isWritable: true },
    { pubkey: args.platform, isSigner: false, isWritable: true },
    { pubkey: args.seller, isSigner: false, isWritable: true },
    { pubkey: args.agent, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: args.payer, isSigner: true, isWritable: true },
    { pubkey: args.binding, isSigner: false, isWritable: false },
    { pubkey: args.passportConfig, isSigner: false, isWritable: false },
    { pubkey: args.answerLeave, isSigner: false, isWritable: true },
    { pubkey: args.answerOpen, isSigner: false, isWritable: true },
    { pubkey: args.answerFunder, isSigner: false, isWritable: true },
  ];
}
