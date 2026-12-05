/**
 * Typed Wallet Standard fixtures for tests — full owner shapes, no casts.
 */

import type { Wallet, WalletAccount } from "@wallet-standard/base";

const FIXTURE_ICON = "data:image/svg+xml;base64," as const;
const FIXTURE_CHAIN = "solana:devnet" as const;

/** Minimal Wallet Standard wallet that satisfies the product type. */
export function fixtureWallet(overrides?: Partial<Wallet>): Wallet {
  return {
    version: "1.0.0",
    name: "Fake",
    icon: FIXTURE_ICON,
    chains: [FIXTURE_CHAIN],
    accounts: [],
    features: {},
    ...overrides,
  };
}

/** Minimal WalletAccount for Solana signMessage / deposit fixtures. */
export function fixtureWalletAccount(args: {
  address: string;
  publicKey: Uint8Array;
  features?: readonly `${string}:${string}`[];
}): WalletAccount {
  return {
    address: args.address,
    publicKey: args.publicKey,
    chains: [FIXTURE_CHAIN],
    features: args.features ?? ["solana:signMessage"],
  };
}
