/**
 * Wallet Standard → SVM write / sign-message port binding.
 *
 * Lives beside the SVM session owner: the `Wallet` handle is obtained from
 * {@link useSvmAccountAdapter} / session; this module only binds the feature.
 * Features: `solana:signAndSendTransaction` and `solana:signMessage`.
 * No cluster invent.
 */

import type { Wallet, WalletAccount } from "@wallet-standard/base";

import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";

const SOLANA_SIGN_AND_SEND = "solana:signAndSendTransaction";
const SOLANA_SIGN_MESSAGE = "solana:signMessage";

type SignAndSendFeature = {
  signAndSendTransaction: (
    ...inputs: readonly {
      account: WalletAccount;
      chain: `${string}:${string}`;
      transaction: Uint8Array;
    }[]
  ) => Promise<readonly { signature: Uint8Array }[]>;
};

type SignMessageFeature = {
  signMessage: (
    ...inputs: readonly { account: WalletAccount; message: Uint8Array }[]
  ) => Promise<readonly { signedMessage: Uint8Array; signature: Uint8Array }[]>;
};

export type CreateSvmSignAndSendPortCause =
  | "wallet_cannot_sign_and_send"
  | "no_connected_account";

export type CreateSvmSignAndSendPortResult =
  | { ok: true; port: SvmSignAndSendPort }
  | {
      ok: false;
      cause: CreateSvmSignAndSendPortCause;
      detail: string;
    };

/** Bound Wallet Standard `solana:signMessage` — no wallet handle escapes. */
export type SvmSignMessagePort = {
  publicKey: Uint8Array;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
};

export type CreateSvmSignMessagePortCause =
  | "wallet_cannot_sign_message"
  | "no_connected_account";

export type CreateSvmSignMessagePortResult =
  | { ok: true; port: SvmSignMessagePort }
  | {
      ok: false;
      cause: CreateSvmSignMessagePortCause;
      detail: string;
    };

/**
 * The wallet answered `solana:signMessage` with no output. Named here so the
 * signer does not invent an empty signature and mis-label it as a bad length.
 */
export class SvmSignMessageAbsence extends Error {
  readonly absenceCause = "wallet_returned_no_signature" as const;

  constructor(detail: string) {
    super(detail);
    this.name = "SvmSignMessageAbsence";
  }
}

/**
 * Bind Wallet Standard `solana:signAndSendTransaction` into the write port.
 * Refuses by name when the feature is absent or no account is connected.
 * Does not invent a cluster — `chain` is supplied by the write adapter from
 * {@link walletStandardChainOf}.
 */
export function createSvmSignAndSendPort(
  wallet: Wallet,
): CreateSvmSignAndSendPortResult {
  const account = wallet.accounts[0];
  if (account == null) {
    return {
      ok: false,
      cause: "no_connected_account",
      detail: `Wallet ${wallet.name} has no connected account`,
    };
  }

  const feature = wallet.features[SOLANA_SIGN_AND_SEND] as
    | SignAndSendFeature
    | undefined;
  if (
    feature == null ||
    typeof feature.signAndSendTransaction !== "function"
  ) {
    return {
      ok: false,
      cause: "wallet_cannot_sign_and_send",
      detail: `Wallet ${wallet.name} does not support ${SOLANA_SIGN_AND_SEND}`,
    };
  }

  const port: SvmSignAndSendPort = {
    async signAndSendTransaction({ transaction, chain }) {
      const [output] = await feature.signAndSendTransaction({
        account,
        chain: chain as `${string}:${string}`,
        transaction,
      });
      if (output == null || output.signature == null) {
        return new Uint8Array(0);
      }
      return output.signature;
    },
  };
  return { ok: true, port };
}

/**
 * Bind Wallet Standard `solana:signMessage` for ANS-104 type-4 data items.
 * The storage signer receives this port — it never digs into Wallet Standard.
 */
export function createSvmSignMessagePort(
  wallet: Wallet,
  address: string,
): CreateSvmSignMessagePortResult {
  const account = wallet.accounts.find((a) => a.address === address);
  if (account == null) {
    return {
      ok: false,
      cause: "no_connected_account",
      detail: `Wallet ${wallet.name} has no account ${address}`,
    };
  }

  const feature = wallet.features[SOLANA_SIGN_MESSAGE] as
    | SignMessageFeature
    | undefined;
  if (feature == null || typeof feature.signMessage !== "function") {
    return {
      ok: false,
      cause: "wallet_cannot_sign_message",
      detail: `Wallet ${wallet.name} does not support ${SOLANA_SIGN_MESSAGE}`,
    };
  }

  const port: SvmSignMessagePort = {
    publicKey: Uint8Array.from(account.publicKey),
    async signMessage(message) {
      const [out] = await feature.signMessage({ account, message });
      if (out == null || out.signature == null) {
        throw new SvmSignMessageAbsence(
          `Wallet ${wallet.name} returned no signature for ${SOLANA_SIGN_MESSAGE}`,
        );
      }
      return out.signature;
    },
  };
  return { ok: true, port };
}
