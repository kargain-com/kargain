/**
 * Sole owner: identity of a Solana program binary.
 * Digest and saved bytes come from the ELF image in that binary, never from
 * the current shipping artifact size or from ProgramData padding.
 */

import { createHash } from "node:crypto";

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;
const SHT_NOBITS = 8;

function u16(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function u32(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function u64(buf: Uint8Array, offset: number): number {
  const lo = u32(buf, offset);
  const hi = u32(buf, offset + 4);
  const value = hi * 2 ** 32 + lo;
  if (!Number.isSafeInteger(value)) {
    throw new Error("svm-program-binary-identity: ELF field exceeds safe integer");
  }
  return value;
}

/** Byte length of the ELF image encoded at the start of `buf`. */
export function elfImageByteLength(buf: Uint8Array): number {
  if (buf.byteLength < 64) {
    throw new Error("svm-program-binary-identity: truncated ELF");
  }
  for (let i = 0; i < ELF_MAGIC.length; i++) {
    if (buf[i] !== ELF_MAGIC[i]) {
      throw new Error("svm-program-binary-identity: not an ELF");
    }
  }
  if (buf[4] !== 2) {
    throw new Error("svm-program-binary-identity: ELF is not 64-bit");
  }
  const ePhoff = u64(buf, 32);
  const eShoff = u64(buf, 40);
  const eEhsize = u16(buf, 52) || 64;
  const ePhentsize = u16(buf, 54);
  const ePhnum = u16(buf, 56);
  const eShentsize = u16(buf, 58);
  const eShnum = u16(buf, 60);
  let end = eEhsize;
  end = Math.max(end, ePhoff + ePhentsize * ePhnum);
  end = Math.max(end, eShoff + eShentsize * eShnum);
  for (let i = 0; i < ePhnum; i++) {
    const off = ePhoff + i * ePhentsize;
    if (off + 40 > buf.byteLength) {
      throw new Error("svm-program-binary-identity: truncated program header");
    }
    end = Math.max(end, u64(buf, off + 8) + u64(buf, off + 32));
  }
  for (let i = 0; i < eShnum; i++) {
    const off = eShoff + i * eShentsize;
    if (off + 40 > buf.byteLength) {
      throw new Error("svm-program-binary-identity: truncated section header");
    }
    if (u32(buf, off + 4) === SHT_NOBITS) continue;
    end = Math.max(end, u64(buf, off + 24) + u64(buf, off + 32));
  }
  if (end <= 0 || end > buf.byteLength) {
    throw new Error("svm-program-binary-identity: ELF image exceeds binary");
  }
  return end;
}

/** ELF image of `buf`. Bytes after the image must be zero ProgramData padding. */
export function programBinaryImage(buf: Uint8Array): Uint8Array {
  const length = elfImageByteLength(buf);
  for (let i = length; i < buf.byteLength; i++) {
    if (buf[i] !== 0) {
      throw new Error("svm-program-binary-identity: padding after ELF is not empty");
    }
  }
  return buf.subarray(0, length);
}

export function programBinaryDigest(buf: Uint8Array): {
  digest: string;
  bytes: number;
  image: Uint8Array;
} {
  const image = programBinaryImage(buf);
  return {
    digest: createHash("sha256").update(image).digest("hex"),
    bytes: image.byteLength,
    image,
  };
}
