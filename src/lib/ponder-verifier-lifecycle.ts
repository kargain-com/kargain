/**
 * Verifier row lifecycle for Ponder handlers.
 *
 * Indexers observe a bounded event window (start block, reindex checkpoints).
 * Creation events upsert rows; mutation and deactivation patch only when a row
 * exists — absent row means desired state already holds (idempotent no-op).
 *
 * Verifier PK is chain-scoped: `${chainId}-${address.toLowerCase()}` (SPEC §I.12.12).
 * Document fields (slug, location) are joined at read from kargain_metadata (ADR 0020).
 */

import { getAddress } from "viem";

import { uriBecameCurrentAt } from "../../lib/metadata/uri-became-current";
import { verifier } from "../../ponder.schema";

/** Checksummed EOA for `verifier.address` column (matches passport.owner writes). */
export function normalizeVerifierAddress(address: string): `0x${string}` {
  return getAddress(address as `0x${string}`);
}

export type VerifierRow = {
  id: string;
  chainId: number;
  address: string;
  category: number;
  name: string;
  metadataURI: string;
  /** Stake asset address; `0x000…0` = native ETH (ClaimablePayouts / Auction convention). */
  stakeAsset: string;
  stakeAmount: string;
  verificationFee: bigint;
  active: boolean;
  joinedAt: bigint;
  leftAt: bigint;
  lastMetadataChangeAt: bigint;
};

export type VerifierPatch = Partial<
  Pick<
    VerifierRow,
    | "chainId"
    | "address"
    | "category"
    | "name"
    | "metadataURI"
    | "stakeAsset"
    | "stakeAmount"
    | "verificationFee"
    | "active"
    | "joinedAt"
    | "leftAt"
    | "lastMetadataChangeAt"
  >
>;

/** Ponder 0.16 indexing `context.db` subset for verifier table. */
export type VerifierIndexerDb = {
  find: (table: typeof verifier, key: { id: string }) => Promise<VerifierRow | null>;
  insert: (table: typeof verifier) => {
    values: (values: VerifierRow) => {
      onConflictDoUpdate: (values: VerifierPatch) => Promise<unknown>;
    };
  };
  update: (table: typeof verifier, key: { id: string }) => {
    set: (values: VerifierPatch) => Promise<unknown>;
  };
};

/** Chain-scoped verifier PK (SPEC §I.12.12). */
export function normalizeVerifierId(chainId: number, address: string): string {
  return `${chainId}-${address.toLowerCase()}`;
}

/** Normalize stake asset from VerifierJoined (address(0) = native). */
export function normalizeStakeAsset(asset: string): string {
  return asset.toLowerCase();
}

export function verifierJoinedRow(
  chainId: number,
  verifierAddress: string,
  asset: string,
  amount: bigint,
  timestamp: bigint,
): VerifierRow {
  const id = normalizeVerifierId(chainId, verifierAddress);
  return {
    id,
    chainId,
    address: normalizeVerifierAddress(verifierAddress),
    category: 5,
    name: "",
    metadataURI: "",
    stakeAsset: normalizeStakeAsset(asset),
    stakeAmount: amount.toString(),
    verificationFee: 0n,
    active: true,
    joinedAt: timestamp,
    leftAt: 0n,
    lastMetadataChangeAt: 0n,
  };
}

export function verifierJoinedConflictUpdate(
  chainId: number,
  verifierAddress: string,
  asset: string,
  amount: bigint,
  timestamp: bigint,
): VerifierPatch {
  return {
    chainId,
    address: normalizeVerifierAddress(verifierAddress),
    stakeAsset: normalizeStakeAsset(asset),
    stakeAmount: amount.toString(),
    active: true,
    joinedAt: timestamp,
  };
}

export function verifierLeftPatch(timestamp: bigint): VerifierPatch {
  return {
    active: false,
    stakeAmount: "0",
    leftAt: timestamp,
  };
}

export function verificationFeePatch(fee: bigint): VerifierPatch {
  return { verificationFee: fee };
}

export function proPassMintedRow(
  chainId: number,
  holder: string,
  category: number,
  name: string,
  metadataURI: string,
  eventTime: bigint,
  previousUri: string | null = null,
  previousTime: bigint = 0n,
): VerifierRow {
  const id = normalizeVerifierId(chainId, holder);
  return {
    id,
    chainId,
    address: normalizeVerifierAddress(holder),
    category,
    name,
    metadataURI,
    stakeAsset: "0x0000000000000000000000000000000000000000",
    stakeAmount: "0",
    verificationFee: 0n,
    active: true,
    joinedAt: 0n,
    leftAt: 0n,
    lastMetadataChangeAt: uriBecameCurrentAt(
      previousUri,
      previousTime,
      metadataURI,
      eventTime,
    ),
  };
}

export function proPassMintedConflictUpdate(
  chainId: number,
  holder: string,
  category: number,
  name: string,
  metadataURI: string,
  eventTime: bigint,
  previousUri: string | null,
  previousTime: bigint,
): VerifierPatch {
  return {
    chainId,
    address: normalizeVerifierAddress(holder),
    category,
    name,
    metadataURI,
    active: true,
    lastMetadataChangeAt: uriBecameCurrentAt(
      previousUri,
      previousTime,
      metadataURI,
      eventTime,
    ),
  };
}

export function proPassProfilePatch(
  category: number,
  name: string,
  metadataURI: string,
  eventTime: bigint,
  previousUri: string | null,
  previousTime: bigint,
): VerifierPatch {
  return {
    category,
    name,
    metadataURI,
    lastMetadataChangeAt: uriBecameCurrentAt(
      previousUri,
      previousTime,
      metadataURI,
      eventTime,
    ),
  };
}

export function proPassBurnedPatch(): VerifierPatch {
  return { active: false };
}

export async function patchVerifierIfExists(
  db: VerifierIndexerDb,
  id: string,
  patch: VerifierPatch,
): Promise<boolean> {
  const existing = await db.find(verifier, { id });
  if (!existing) return false;
  await db.update(verifier, { id }).set(patch);
  return true;
}

export async function upsertVerifierFromStakingJoin(
  db: VerifierIndexerDb,
  chainId: number,
  verifierAddress: string,
  asset: string,
  amount: bigint,
  timestamp: bigint,
): Promise<void> {
  const row = verifierJoinedRow(chainId, verifierAddress, asset, amount, timestamp);
  await db
    .insert(verifier)
    .values(row)
    .onConflictDoUpdate(
      verifierJoinedConflictUpdate(chainId, verifierAddress, asset, amount, timestamp),
    );
}

export async function upsertVerifierFromProPassMint(
  db: VerifierIndexerDb,
  chainId: number,
  holder: string,
  category: number,
  name: string,
  metadataURI: string,
  eventTime: bigint,
): Promise<void> {
  const id = normalizeVerifierId(chainId, holder);
  const existing = await db.find(verifier, { id });
  const previousUri = existing?.metadataURI ?? null;
  const previousTime = existing?.lastMetadataChangeAt ?? 0n;
  const row = proPassMintedRow(
    chainId,
    holder,
    category,
    name,
    metadataURI,
    eventTime,
    previousUri,
    previousTime,
  );
  await db
    .insert(verifier)
    .values(row)
    .onConflictDoUpdate(
      proPassMintedConflictUpdate(
        chainId,
        holder,
        category,
        name,
        metadataURI,
        eventTime,
        previousUri,
        previousTime,
      ),
    );
}
