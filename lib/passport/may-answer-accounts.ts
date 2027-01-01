/**
 * Sole owner of registry-ordered may-answer accounts.
 *
 * One answer PDA per registered encumbrance source, in registry order.
 * Key: that source's seed prefix + token_id + the instruction intent.
 * Permission simulation and FixedPrice open both consume this list.
 */

import type { EncumbranceSourceDecoded } from "@/lib/svm/decode-account-state";
import type { DeriveSvmPdaResult } from "@/lib/svm/derive-pda";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";

export type MayAnswerDerivePda = (input: {
  recipe: string;
  programId: string;
  seeds?: Record<string, string | number | Uint8Array>;
}) => Promise<DeriveSvmPdaResult>;

export type DeriveMayAnswerAccountsCause =
  | "invalid_token_id"
  | "encumbrance_seed_required"
  | "pda_failed";

export type DeriveMayAnswerAccountsResult =
  | { ok: true; answers: readonly string[] }
  | { ok: false; cause: DeriveMayAnswerAccountsCause; detail: string };

/**
 * Derive one OpenConsignment / LeaveChain answer per source, registry order.
 * Empty prefix or a failed PDA refuse by name — never invent a source.
 */
export async function deriveMayAnswerAccounts(args: {
  tokenId: string;
  intent: number;
  sources: readonly EncumbranceSourceDecoded[];
  derivePda: MayAnswerDerivePda;
}): Promise<DeriveMayAnswerAccountsResult> {
  let tokenBytes: Uint8Array;
  try {
    tokenBytes = tokenIdToBytes32(args.tokenId);
  } catch (err) {
    return {
      ok: false,
      cause: "invalid_token_id",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const answers: string[] = [];
  for (const source of args.sources) {
    if (source.seedPrefixBytes.length === 0) {
      return {
        ok: false,
        cause: "encumbrance_seed_required",
        detail: `empty seed prefix for ${source.programId}`,
      };
    }
    const answer = await args.derivePda({
      recipe: "kargain-encumbrance/answer",
      programId: source.programId,
      seeds: {
        seed_prefix: source.seedPrefixBytes,
        token_id: tokenBytes,
        intent: args.intent,
      },
    });
    if (!answer.ok) {
      return {
        ok: false,
        cause: "pda_failed",
        detail: `${answer.cause}:${answer.detail}`,
      };
    }
    answers.push(answer.address);
  }
  return { ok: true, answers };
}
