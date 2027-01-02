/**
 * Borsh program-data builders for SVM ingest/projection fixtures.
 */

import { splitDiscriminatorAndBody } from "../../../lib/svm/event-discriminators.js";

function borshString(value: string): Buffer {
  const body = Buffer.from(value, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
}

function tokenIdBytes32(tokenId: bigint): Buffer {
  const out = Buffer.alloc(32);
  let v = tokenId;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function pubkey32FromSeed(seed: number): Buffer {
  const out = Buffer.alloc(32);
  out[31] = seed & 0xff;
  return out;
}

export function buildProgramDataLine(args: {
  discriminatorHex: string;
  body: Buffer;
}): string {
  const disc = Buffer.from(args.discriminatorHex, "hex");
  const payload = Buffer.concat([disc, args.body]);
  return `Program data: ${payload.toString("base64")}`;
}

export function buildRecordAppendedBody(args: {
  tokenId: bigint;
  authorSeed?: number;
  recordType?: string;
  description?: string;
  evidenceCID?: string;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.authorSeed ?? 1),
    borshString(args.recordType ?? "service"),
    borshString(args.description ?? "SVM fixture record"),
    borshString(args.evidenceCID ?? "ar://fixture-record"),
  ]);
}

export function buildPassportUriUpdatedBody(args: {
  tokenId: bigint;
  newUri: string;
  authorSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    borshString(args.newUri),
    pubkey32FromSeed(args.authorSeed ?? 2),
  ]);
}

export function buildPassportMintedBody(args: {
  tokenId: bigint;
  toSeed?: number;
  uri?: string;
}): Buffer {
  return Buffer.concat([
    pubkey32FromSeed(args.toSeed ?? 3),
    tokenIdBytes32(args.tokenId),
    borshString(args.uri ?? "ar://svm-mint-uri"),
  ]);
}

function u64LE(value: bigint | number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value), 0);
  return out;
}

function u16LE(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value, 0);
  return out;
}

export function fixturePubkey(seed: number): Buffer {
  return pubkey32FromSeed(seed);
}

export function buildPassportVerifiedBody(args: {
  tokenId: bigint;
  verifierSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.verifierSeed ?? 4),
  ]);
}

export function buildPassportDisputedBody(args: {
  tokenId: bigint;
  disputerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.disputerSeed ?? 5),
  ]);
}

export function buildChallengeOpenedBody(args: {
  subjectId: bigint;
  challengerSeed?: number;
  bondAmount?: bigint;
  windowDuration?: bigint;
  openedAt?: bigint;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.subjectId),
    pubkey32FromSeed(args.challengerSeed ?? 5),
    u64LE(args.bondAmount ?? 1_000_000n),
    u64LE(args.windowDuration ?? 86_400n),
    u64LE(args.openedAt ?? 1n),
  ]);
}

export function buildChallengeJudgedBody(args: {
  subjectId: bigint;
  challengerSeed?: number;
  judgeSeed?: number;
  /** 1 = RejectDispute (upholds verification); 0 = ConfirmDispute. */
  outcome?: number;
  bondRecipientSeed?: number;
  bondAmount?: bigint;
  windowDuration?: bigint;
  openedAt?: bigint;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.subjectId),
    pubkey32FromSeed(args.challengerSeed ?? 5),
    pubkey32FromSeed(args.judgeSeed ?? 6),
    Buffer.from([args.outcome ?? 1]),
    pubkey32FromSeed(args.bondRecipientSeed ?? 4),
    u64LE(args.bondAmount ?? 1_000_000n),
    u64LE(args.windowDuration ?? 86_400n),
    u64LE(args.openedAt ?? 1n),
  ]);
}

export function buildVerificationResetBody(args: {
  tokenId: bigint;
  authorSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.authorSeed ?? 2),
  ]);
}

export function buildConsignmentOpenedBody(args: {
  tokenId: bigint;
  sellerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.sellerSeed ?? 3),
    pubkey32FromSeed(0),
    pubkey32FromSeed(0),
    Buffer.from([0]),
    Buffer.alloc(32),
    u64LE(0),
    Buffer.from([0]),
    u16LE(0),
    u64LE(0),
    u16LE(0),
    u64LE(1),
  ]);
}

export function buildBoughtBody(args: {
  tokenId: bigint;
  buyerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.buyerSeed ?? 7),
    pubkey32FromSeed(0),
    u64LE(1),
  ]);
}

export function buildExternalPaymentConfirmedBody(args: {
  tokenId: bigint;
  buyerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.buyerSeed ?? 7),
    pubkey32FromSeed(3),
  ]);
}

export function buildSettledBody(args: {
  tokenId: bigint;
  buyerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.buyerSeed ?? 7),
    u64LE(1),
    u64LE(1),
  ]);
}

export function buildReversalCompletedBody(args: {
  tokenId: bigint;
  buyerSeed?: number;
}): Buffer {
  return Buffer.concat([
    tokenIdBytes32(args.tokenId),
    pubkey32FromSeed(args.buyerSeed ?? 7),
  ]);
}

export function buildConsignmentClosedBody(args: { tokenId: bigint }): Buffer {
  return Buffer.concat([tokenIdBytes32(args.tokenId), Buffer.from([0])]);
}

export const RECORD_APPENDED_DISC = "a4a50441bfe85272";
export const PASSPORT_URI_UPDATED_DISC = "51eaab4a9af303ff";
export const PASSPORT_MINTED_DISC = "c432456ccb330992";
export const PASSPORT_VERIFIED_DISC = "9f9f32981e5b424f";
export const PASSPORT_DISPUTED_DISC = "42e954d90b80c360";
export const CHALLENGE_OPENED_DISC = "2a53a53e50113fb5";
export const CHALLENGE_JUDGED_DISC = "414586645cb541ec";
export const VERIFICATION_RESET_DISC = "e44e1273c64b0447";
export const CONSIGNMENT_OPENED_DISC = "3819bb573e230845";
export const CONSIGNMENT_CLOSED_DISC = "07e7e56ee7afc884";
export const BOUGHT_DISC = "c138d7189c4c2a68";
export const EXTERNAL_PAYMENT_CONFIRMED_DISC = "308cb1c99be72fc9";
export const SETTLED_DISC = "e8d228118e7c91ee";
export const REVERSAL_COMPLETED_DISC = "5893f5a90cae6091";

export function globalTokenId(namespace: number, localSeq: number): bigint {
  return (BigInt(namespace) << 128n) | BigInt(localSeq);
}

/** Decode body only — for unit tests. */
export function decodeFixturePayload(args: {
  discriminatorHex: string;
  body: Buffer;
}): Buffer {
  const payload = Buffer.concat([Buffer.from(args.discriminatorHex, "hex"), args.body]);
  const split = splitDiscriminatorAndBody(payload);
  if (!split) throw new Error("invalid fixture payload");
  return split.body;
}
