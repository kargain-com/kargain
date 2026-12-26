/**
 * Associated token address of a wallet or PDA, a mint, and the mint's token program.
 * Escrow and payout accounts of the stand stand at this address.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(__dirname, "../lab/package.json"));
const { PublicKey, TransactionInstruction } = require("@solana/web3.js") as typeof import("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
} = require("@solana/spl-token") as typeof import("@solana/spl-token");

export function associatedTokenAddress(
  owner: InstanceType<typeof PublicKey>,
  mint: InstanceType<typeof PublicKey>,
  tokenProgram: InstanceType<typeof PublicKey> = TOKEN_PROGRAM_ID,
): InstanceType<typeof PublicKey> {
  return getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
}

export function createAssociatedTokenIx(
  payer: InstanceType<typeof PublicKey>,
  owner: InstanceType<typeof PublicKey>,
  mint: InstanceType<typeof PublicKey>,
  tokenProgram: InstanceType<typeof PublicKey> = TOKEN_PROGRAM_ID,
): InstanceType<typeof TransactionInstruction> {
  const ata = associatedTokenAddress(owner, mint, tokenProgram);
  return createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, mint, tokenProgram);
}
