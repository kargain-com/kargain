/**
 * The node typecheck project has no DOM lib, yet browser-side owners
 * (`lib/storage/data-item-signers.ts`) name the WebCrypto `CryptoKey` type and
 * run unchanged under Node. Alias the global names to Node's own WebCrypto
 * types so a script can drive those owners.
 */
import type { webcrypto } from "node:crypto";

declare global {
  type CryptoKey = webcrypto.CryptoKey;
  type CryptoKeyPair = webcrypto.CryptoKeyPair;
}
