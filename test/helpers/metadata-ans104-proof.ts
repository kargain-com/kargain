/**
 * Independent ANS-104 proof for the metadata-capture stand (ADR 0020 Context 10).
 * Corrected on its own terms: type from owner/signature lengths; no GraphQL size.
 * Must not import lib/metadata-capture — a product defect must not green the stand.
 */

import { createHash } from "node:crypto";

import {
  deepHash,
  EthereumSigner,
  HexSolanaSigner,
  serializeTags,
  stringToBuffer,
} from "@dha-team/arbundles";

import type { SignatureHeader } from "../fixtures/ar-gateway-metadata/index.ts";

export type ProofResult = {
  idOk: boolean;
  sigOk: boolean;
  ok: boolean;
  signatureType: 3 | 4 | null;
  ownerLen: number;
  dataLen: number;
  reason?: string;
};

function b64urlToBuf(s: string): Buffer {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(
    (s + pad).replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
}

export function bufToB64url(buf: Uint8Array): string {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function signatureIdMatches(
  signatureB64url: string,
  id: string,
): boolean {
  const signature = b64urlToBuf(signatureB64url);
  return bufToB64url(createHash("sha256").update(signature).digest()) === id;
}

/** Stand-local: type 3 = 65/65, type 4 = 32/64. */
function signatureTypeFromLengths(
  ownerLen: number,
  signatureLen: number,
): 3 | 4 | null {
  if (ownerLen === 65 && signatureLen === 65) return 3;
  if (ownerLen === 32 && signatureLen === 64) return 4;
  return null;
}

/**
 * Prove that `bytes` are the data the id commits to, given a GraphQL header.
 * Types 3 (Ethereum) and 4 (Solana) only.
 */
export async function proveMetadataDocument(
  bytes: Uint8Array,
  header: SignatureHeader,
): Promise<ProofResult> {
  const signature = b64urlToBuf(header.signature);
  const owner = b64urlToBuf(header.owner.key);
  const idOk = signatureIdMatches(header.signature, header.id);
  const signatureType = signatureTypeFromLengths(owner.length, signature.length);
  if (signatureType == null) {
    return {
      idOk,
      sigOk: false,
      ok: false,
      signatureType: null,
      ownerLen: owner.length,
      dataLen: bytes.byteLength,
      reason: "unsupported_signature_type",
    };
  }

  const target =
    header.recipient && header.recipient.length > 0
      ? b64urlToBuf(header.recipient)
      : new Uint8Array(0);
  const anchor =
    header.anchor && header.anchor.length > 0
      ? b64urlToBuf(header.anchor)
      : new Uint8Array(0);
  const tags = serializeTags(
    header.tags.map((t) => ({ name: t.name, value: t.value })),
  );

  const sigData = await deepHash([
    stringToBuffer("dataitem"),
    stringToBuffer("1"),
    stringToBuffer(String(signatureType)),
    owner,
    target,
    anchor,
    tags,
    bytes,
  ]);

  let sigOk = false;
  try {
    if (signatureType === 3) {
      sigOk = await EthereumSigner.verify(owner, sigData, signature);
    } else {
      sigOk = await HexSolanaSigner.verify(owner, sigData, signature);
    }
  } catch {
    return {
      idOk,
      sigOk: false,
      ok: false,
      signatureType,
      ownerLen: owner.length,
      dataLen: bytes.byteLength,
      reason: "verify_threw",
    };
  }

  return {
    idOk,
    sigOk,
    ok: idOk && sigOk,
    signatureType,
    ownerLen: owner.length,
    dataLen: bytes.byteLength,
  };
}
