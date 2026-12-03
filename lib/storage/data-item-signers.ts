/**
 * ANS-104 data-item signers (ADR 0017 Decision 3) — browser-side, web build of
 * `@dha-team/arbundles`. The Turbo SDK is not a dependency.
 *
 * - EVM: `InjectedEthereumSigner` over a wallet raw `signMessage` (type 3).
 *   The recovered public key is cached per address and accepted only if it
 *   derives that address. Contract wallets are refused before any signing
 *   prompt (ANS-104 type 3 needs ECDSA recovery).
 * - Solana: `HexInjectedSolanaSigner` over Wallet Standard `solana:signMessage`
 *   (type 4). No `@solana/web3.js`, no `signTransaction`.
 * - Throwaway: an in-memory, non-extractable ed25519 key (type 2) that signs
 *   the inner photo items of a bundle. It holds no funds, never leaves memory
 *   and is dropped after the batch is signed.
 *
 * Kargain never sees or stores a user key; the only thing kept in the browser
 * is a public key per EVM address.
 */

import {
  HexInjectedSolanaSigner,
  InjectedEthereumSigner,
  type Signer,
} from "@dha-team/arbundles/web";
import { isAddressEqual, isHex, stringToBytes } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import { generateKeyPair, signBytes } from "@solana/kit";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

import {
  readAccountKind,
  type ReadAccountKindResult,
} from "@/lib/web3/wallet-account";

export type StorageDataItemSigner = Signer;

/** Private key of the throwaway ed25519 pair — typed from kit, no DOM CryptoKey. */
type ThrowawayPrivateKey = Awaited<
  ReturnType<typeof generateKeyPair>
>["privateKey"];

// ---------------------------------------------------------------- causes

export type DataItemSignerCause =
  | "no_connected_account"
  | "wallet_cannot_sign_message"
  | "wallet_returned_bad_signature"
  | "contract_wallet"
  | "account_kind_unreadable"
  | "public_key_mismatch"
  | "throwaway_unavailable";

export type DataItemSignerResult =
  | { ok: true; signer: StorageDataItemSigner }
  | { ok: false; cause: DataItemSignerCause; detail?: string };

/** Typed carrier thrown from inside a signer's `sign` (arbundles calls it). */
export class DataItemSignerRefusal extends Error {
  readonly signerCause: DataItemSignerCause;

  constructor(signerCause: DataItemSignerCause, detail?: string) {
    super(detail ?? signerCause);
    this.name = "DataItemSignerRefusal";
    this.signerCause = signerCause;
  }
}

export function dataItemSignerCauseOf(err: unknown): DataItemSignerCause | null {
  return err instanceof DataItemSignerRefusal ? err.signerCause : null;
}

export function dataItemSignerRefusalMessage(
  cause: DataItemSignerCause,
): string {
  switch (cause) {
    case "no_connected_account":
      return "Connect your wallet to continue.";
    case "wallet_cannot_sign_message":
      return "This wallet cannot sign messages, which storage uploads need. Use another wallet.";
    case "wallet_returned_bad_signature":
      return "The wallet returned a signature the storage service cannot use. Nothing was uploaded.";
    case "contract_wallet":
      return "Smart contract wallets cannot sign storage uploads. Switch to a standard wallet (EOA) for upload.";
    case "account_kind_unreadable":
      return "Your wallet type could not be checked. Nothing was signed. Try again.";
    case "public_key_mismatch":
      return "The wallet signature does not match the connected address. Nothing was uploaded.";
    case "throwaway_unavailable":
      return "This browser cannot create the temporary key photo uploads need. Use a current browser.";
    default: {
      const _exhaustive: never = cause;
      return _exhaustive;
    }
  }
}

// ------------------------------------------------------------ pubkey cache

/** Public key (hex, uncompressed 65 bytes) per EVM address. Never a secret. */
export type DataItemPublicKeyStore = {
  get: (address: string) => string | null;
  set: (address: string, publicKeyHex: string) => void;
};

const PUBKEY_KEY_PREFIX = "kargain:storage-signer-pubkey:v1:";

export function createLocalStorageDataItemPublicKeyStore(): DataItemPublicKeyStore {
  return {
    get: (address) => {
      try {
        if (typeof localStorage === "undefined") return null;
        return localStorage.getItem(
          `${PUBKEY_KEY_PREFIX}${address.toLowerCase()}`,
        );
      } catch {
        return null;
      }
    },
    set: (address, publicKeyHex) => {
      try {
        if (typeof localStorage === "undefined") return;
        localStorage.setItem(
          `${PUBKEY_KEY_PREFIX}${address.toLowerCase()}`,
          publicKeyHex,
        );
      } catch {
        /* the cache only saves a prompt */
      }
    },
  };
}

export function createMemoryDataItemPublicKeyStore(): DataItemPublicKeyStore {
  const map = new Map<string, string>();
  return {
    get: (address) => map.get(address.toLowerCase()) ?? null,
    set: (address, hex) => {
      map.set(address.toLowerCase(), hex);
    },
  };
}

/** True iff `publicKeyHex` is an uncompressed secp256k1 key deriving `address`. */
export function publicKeyDerivesAddress(
  publicKeyHex: string,
  address: `0x${string}`,
): boolean {
  if (!isHex(publicKeyHex) || publicKeyHex.length !== 2 + 65 * 2) return false;
  try {
    return isAddressEqual(publicKeyToAddress(publicKeyHex), address);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- EVM

/** EIP-191 `personal_sign` over raw bytes (viem / wagmi `signMessage`). */
export type EvmRawSignMessage = (args: {
  message: { raw: Uint8Array };
}) => Promise<`0x${string}`>;

function hexToBuffer(hex: string): Buffer {
  return Buffer.from(hex.startsWith("0x") ? hex.slice(2) : hex, "hex");
}

export type EvmDataItemSignerArgs = {
  address: `0x${string}`;
  /** Namespace (chain id) the upload is bound to; the contract check runs there. */
  namespace: number;
  signMessage: EvmRawSignMessage;
  readAccountKind?: (
    chainId: number,
    address: `0x${string}`,
  ) => Promise<ReadAccountKindResult>;
  publicKeyStore?: DataItemPublicKeyStore;
};

/**
 * EVM data-item signer. Refuses contract wallets before the first prompt; takes
 * the public key from the cache when it derives `address`, otherwise recovers
 * it from one fixed-message signature and accepts it only if it derives
 * `address`.
 */
export async function createEvmDataItemSigner(
  args: EvmDataItemSignerArgs,
): Promise<DataItemSignerResult> {
  const kindReader = args.readAccountKind ?? readAccountKind;
  const kind = await kindReader(args.namespace, args.address);
  if (!kind.ok) {
    return { ok: false, cause: "account_kind_unreadable", detail: kind.cause };
  }
  if (kind.kind === "contract") {
    return { ok: false, cause: "contract_wallet" };
  }

  // `signMessage(string)` is EIP-191 over the UTF-8 bytes, identical to a raw
  // personal_sign of those bytes.
  const signer = new InjectedEthereumSigner({
    getSigner: () => ({
      signMessage: async (message: string | ArrayLike<number>) => {
        const raw =
          typeof message === "string"
            ? stringToBytes(message)
            : Uint8Array.from(message);
        return args.signMessage({ message: { raw } });
      },
    }),
  });

  const store =
    args.publicKeyStore ?? createLocalStorageDataItemPublicKeyStore();
  const cached = store.get(args.address);
  if (cached != null && publicKeyDerivesAddress(cached, args.address)) {
    signer.publicKey = hexToBuffer(cached);
    return { ok: true, signer };
  }

  await signer.setPublicKey();
  const recovered = `0x${signer.publicKey.toString("hex")}`;
  if (!publicKeyDerivesAddress(recovered, args.address)) {
    return { ok: false, cause: "public_key_mismatch" };
  }
  store.set(args.address, recovered);
  return { ok: true, signer };
}

// ---------------------------------------------------------------- Solana

const SOLANA_SIGN_MESSAGE = "solana:signMessage";
const ED25519_SIGNATURE_BYTES = 64;

type SolanaSignMessageFeature = {
  signMessage: (
    ...inputs: readonly { account: WalletAccount; message: Uint8Array }[]
  ) => Promise<readonly { signedMessage: Uint8Array; signature: Uint8Array }[]>;
};

export type SvmDataItemSignerArgs = {
  wallet: Wallet;
  /** The connected account's address — the signer is bound to it. */
  address: string;
};

/** Solana data-item signer (type 4) over Wallet Standard `solana:signMessage`. */
export function createSvmDataItemSigner(
  args: SvmDataItemSignerArgs,
): DataItemSignerResult {
  const account = args.wallet.accounts.find((a) => a.address === args.address);
  if (account == null) return { ok: false, cause: "no_connected_account" };
  const feature = args.wallet.features[SOLANA_SIGN_MESSAGE] as
    | SolanaSignMessageFeature
    | undefined;
  if (feature == null || typeof feature.signMessage !== "function") {
    return {
      ok: false,
      cause: "wallet_cannot_sign_message",
      detail: args.wallet.name,
    };
  }
  const signer = new HexInjectedSolanaSigner({
    publicKey: { toBuffer: () => Buffer.from(account.publicKey) },
    signMessage: async (message: Uint8Array): Promise<Uint8Array> => {
      const [out] = await feature.signMessage({ account, message });
      if (out == null || out.signature.byteLength !== ED25519_SIGNATURE_BYTES) {
        throw new DataItemSignerRefusal("wallet_returned_bad_signature");
      }
      return out.signature;
    },
  });
  return { ok: true, signer };
}

// ------------------------------------------------------------ throwaway

/**
 * Ephemeral ed25519 (ANS-104 type 2) signer for the inner items of a photo
 * bundle. The private key is non-extractable and lives only in this object.
 */
class ThrowawayEd25519Signer implements Signer {
  readonly signatureType = 2;
  readonly signatureLength = ED25519_SIGNATURE_BYTES;
  readonly ownerLength = 32;
  readonly publicKey: Buffer;
  private privateKey: ThrowawayPrivateKey | null;

  constructor(privateKey: ThrowawayPrivateKey, publicKeyRaw: Uint8Array) {
    this.privateKey = privateKey;
    this.publicKey = Buffer.from(publicKeyRaw);
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    if (this.privateKey == null) {
      throw new DataItemSignerRefusal("throwaway_unavailable", "disposed");
    }
    return signBytes(this.privateKey, message);
  }

  dispose(): void {
    this.privateKey = null;
  }
}

export type ThrowawayDataItemSigner = {
  signer: StorageDataItemSigner;
  /** Drop the key reference once the batch is signed. */
  dispose: () => void;
};

export async function createThrowawayDataItemSigner(): Promise<
  | { ok: true; value: ThrowawayDataItemSigner }
  | { ok: false; cause: DataItemSignerCause; detail?: string }
> {
  try {
    const pair = await generateKeyPair();
    const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const signer = new ThrowawayEd25519Signer(
      pair.privateKey,
      new Uint8Array(raw),
    );
    return { ok: true, value: { signer, dispose: () => signer.dispose() } };
  } catch (err) {
    return {
      ok: false,
      cause: "throwaway_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
