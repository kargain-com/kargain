/**
 * Program binary identity comes from the ELF image in that binary.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { synthesizeElf64WithEFlags } from "../scripts/lib/svm-deploy-artifact.ts";
import {
  elfImageByteLength,
  programBinaryDigest,
} from "../scripts/lib/svm-program-binary-identity.ts";

describe("svm-program-binary-identity", () => {
  it("a padded dump hashes to the ELF image, independent of dump length", () => {
    const elf = synthesizeElf64WithEFlags(0x3);
    const shortPad = Uint8Array.from([...elf, 0, 0, 0]);
    const longPad = Uint8Array.from([...elf, ...new Array(40).fill(0)]);
    const image = programBinaryDigest(elf);
    assert.equal(elfImageByteLength(shortPad), elf.byteLength);
    assert.equal(programBinaryDigest(shortPad).digest, image.digest);
    assert.equal(programBinaryDigest(longPad).digest, image.digest);
    assert.equal(
      image.digest,
      createHash("sha256").update(elf).digest("hex"),
    );
    assert.notEqual(
      createHash("sha256").update(shortPad.subarray(0, 1)).digest("hex"),
      image.digest,
    );
  });

  it("non-empty padding after the ELF is refused", () => {
    const elf = synthesizeElf64WithEFlags(0x3);
    const dirty = Uint8Array.from([...elf, 1]);
    assert.throws(() => programBinaryDigest(dirty), /padding after ELF is not empty/);
  });
});
