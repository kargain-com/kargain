/**
 * Sole product owner: simulate PassportIx::May and map the outcome to an
 * EncumbrancePermissionGate (S8-D1 9.3c).
 *
 * Does not re-implement may.rs. Instruction bytes from encodeSvmInstruction;
 * PDAs from deriveSvmPda; RPC via postSolanaJsonRpc only. The only product
 * module that may call simulateTransaction.
 */

import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash as assertBlockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";

import { ENCUMBRANCE_INTENT } from "@/lib/commerce/consignment";
import { AVAILABLE } from "@/lib/challenge/action-gate";
import type { EncumbrancePermissionGate } from "@/lib/passport/encumbrance-permission";
import { deriveMayAnswerAccounts } from "@/lib/passport/may-answer-accounts";
import type { EncumbranceSourceDecoded } from "@/lib/svm/decode-account-state";
import { encodeSvmInstruction } from "@/lib/svm/encode-instruction";
import { deriveSvmPda, type DeriveSvmPdaResult } from "@/lib/svm/derive-pda";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { postSolanaJsonRpc } from "@/lib/svm/solana-json-rpc";
import type { ActiveAccount } from "@/lib/web3/active-account";
import {
  commercialActive,
  type CommercialRegistry,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import type { KeyedEntry } from "@/lib/web3/keyed-multicall";
import { productSvmRpcUrl } from "@/lib/web3/svm-rpc";
import { svmProgramErrorName } from "@/lib/web3/svm-program-errors";

/**
 * Per-request bound for simulatePassportMay RPC (getLatestBlockhash +
 * simulateTransaction).
 *
 * Bound rule: max(3_000, ceil_to_second(max(10 × p95, 3 × max))).
 * Measured on product_rpc, n=100: simulateTransaction
 * p50=34.8 p95=40.3 max=47.0 → derived = 3_000 (floor).
 */
export const SVM_SIMULATE_RPC_TIMEOUT_MS = 3_000;
import { encumbranceSourcesFromConfigEntry } from "@/lib/passport/passport-commerce-facts";

/** LeaveChain / OpenConsignment as carried by PassportIx::May. */
export type PassportMayIntent =
  | typeof ENCUMBRANCE_INTENT.LeaveChain
  | typeof ENCUMBRANCE_INTENT.OpenConsignment;

export type SimulatePassportMayDerivePda = (input: {
  recipe: string;
  programId: string;
  seeds?: Record<string, string | number | Uint8Array>;
}) => Promise<DeriveSvmPdaResult>;

export type SimulatePassportMayArgs = {
  stack: SvmCommercialActiveStack;
  tokenId: string;
  intent: PassportMayIntent;
  /** Connected SVM session address — sole fee-payer source. */
  feePayer: string;
  /** Registry order from decodePassportConfig (prefixes required). */
  sources: readonly EncumbranceSourceDecoded[];
  /** Inject for stand / tests. Default: product public RPC. */
  rpcUrl?: string;
  /** Inject JSON-RPC (tests / stand). Default: postSolanaJsonRpc. */
  postRpc?: typeof postSolanaJsonRpc;
  /**
   * Inject PDA derive for local-validator program ids (stand).
   * Default: {@link deriveSvmPda} (commercial registry only).
   */
  derivePda?: SimulatePassportMayDerivePda;
};

export type SimulatePassportMayResult =
  | { ok: true; gate: EncumbrancePermissionGate }
  | { ok: false; gate: EncumbrancePermissionGate };

type SimValue = {
  err: unknown;
  logs?: string[] | null;
};

/**
 * Fee payer for May simulate: connected SVM session address only.
 * Disconnected / wrong family → fee_payer_required (never a substitute).
 */
export function resolveMaySimulateFeePayer(
  account: ActiveAccount,
):
  | { ok: true; feePayer: string }
  | { ok: false; gate: EncumbrancePermissionGate } {
  if (account.status !== "connected" || account.vm !== "svm") {
    return {
      ok: false,
      gate: { status: "blocked", cause: "fee_payer_required" },
    };
  }
  if (!account.address || account.address.trim().length === 0) {
    return {
      ok: false,
      gate: { status: "blocked", cause: "fee_payer_required" },
    };
  }
  return { ok: true, feePayer: account.address };
}

/**
 * Pure map from simulateTransaction `value.err` → permission gate.
 * Exported for planted red→green coverage; product path goes through
 * {@link simulatePassportMay}.
 */
export function mapMaySimulateErr(err: unknown): EncumbrancePermissionGate {
  if (err == null) {
    return AVAILABLE;
  }
  if (typeof err === "string") {
    if (err === "AccountNotFound" || err === "InvalidAccountForFee") {
      return { status: "blocked", cause: "simulation_unavailable" };
    }
    if (err === "InvalidSeeds") {
      return { status: "blocked", cause: "construction" };
    }
    return { status: "blocked", cause: "simulation_unavailable" };
  }
  if (typeof err !== "object") {
    return { status: "blocked", cause: "simulation_unavailable" };
  }
  const instructionError = (err as { InstructionError?: unknown })
    .InstructionError;
  if (!Array.isArray(instructionError) || instructionError.length < 2) {
    return { status: "blocked", cause: "simulation_unavailable" };
  }
  const detail = instructionError[1];
  if (detail === "InvalidSeeds") {
    return { status: "blocked", cause: "construction" };
  }
  if (
    detail != null &&
    typeof detail === "object" &&
    "Custom" in detail &&
    typeof (detail as { Custom: unknown }).Custom === "number"
  ) {
    const code = (detail as { Custom: number }).Custom;
    const name = svmProgramErrorName(code);
    if (name == null) {
      return { status: "blocked", cause: "unmapped_program_error" };
    }
    switch (name) {
      case "LeaveChainRefused":
      case "OpenConsignmentRefused":
        return { status: "blocked", cause: "refused" };
      case "SourceUnanswerable":
        return {
          status: "blocked",
          cause: "source_unanswerable",
          source: { presence: "not_carried_by_vm" },
        };
      case "NonexistentToken":
        return { status: "blocked", cause: "construction" };
      default:
        return { status: "blocked", cause: "unmapped_program_error" };
    }
  }
  return { status: "blocked", cause: "simulation_unavailable" };
}

async function buildMayWire(args: {
  stack: SvmCommercialActiveStack;
  tokenId: string;
  intent: PassportMayIntent;
  feePayer: string;
  sources: readonly EncumbranceSourceDecoded[];
  blockhash: string;
  lastValidBlockHeight: bigint;
  derivePda: SimulatePassportMayDerivePda;
}): Promise<
  | { ok: true; wireBase64: string }
  | { ok: false; gate: EncumbrancePermissionGate }
> {
  const passport = args.stack.karPassport;
  const derive = args.derivePda;
  let tokenBytes: Uint8Array;
  try {
    tokenBytes = tokenIdToBytes32(args.tokenId);
  } catch {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }

  const encoded = encodeSvmInstruction({
    program: "kar-passport",
    variant: "May",
    fields: { token_id: tokenBytes, intent: args.intent },
  });
  if (!encoded.ok) {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }

  const configPda = await derive({
    recipe: "kar-passport/config",
    programId: passport,
  });
  if (!configPda.ok) {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }
  const assetPda = await derive({
    recipe: "kar-passport/asset",
    programId: passport,
    seeds: { token_id: tokenBytes },
  });
  if (!assetPda.ok) {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }
  const challengePda = await derive({
    recipe: "kargain-bonded-challenge/challenge",
    programId: passport,
    seeds: { subject_id: tokenBytes },
  });
  if (!challengePda.ok) {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }

  const readonly = AccountRole.READONLY;
  const accounts: { address: Address; role: typeof readonly }[] = [
    { address: configPda.address, role: readonly },
    { address: assetPda.address, role: readonly },
    { address: challengePda.address, role: readonly },
  ];

  const mayAnswers = await deriveMayAnswerAccounts({
    tokenId: args.tokenId,
    intent: args.intent,
    sources: args.sources,
    derivePda: derive,
  });
  if (!mayAnswers.ok) {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }
  for (const answer of mayAnswers.answers) {
    try {
      accounts.push({ address: address(answer), role: readonly });
    } catch {
      return { ok: false, gate: { status: "blocked", cause: "construction" } };
    }
  }

  let feePayerAddr: Address;
  let programAddress: Address;
  try {
    feePayerAddr = address(args.feePayer);
    programAddress = address(passport);
  } catch {
    return { ok: false, gate: { status: "blocked", cause: "construction" } };
  }

  let lifetimeBlockhash;
  try {
    lifetimeBlockhash = assertBlockhash(args.blockhash);
  } catch {
    return {
      ok: false,
      gate: { status: "blocked", cause: "simulation_unavailable" },
    };
  }

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayerAddr, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: lifetimeBlockhash,
          lastValidBlockHeight: args.lastValidBlockHeight,
        },
        m,
      ),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress,
          accounts,
          data: encoded.data,
        },
        m,
      ),
  );
  const compiled = compileTransaction(message);
  return {
    ok: true,
    wireBase64: getBase64EncodedWireTransaction(compiled),
  };
}

/**
 * Simulate PassportIx::May for one intent. Fail closed on every non-null err.
 */
export async function simulatePassportMay(
  args: SimulatePassportMayArgs,
): Promise<SimulatePassportMayResult> {
  const rpcUrl = args.rpcUrl ?? productSvmRpcUrl();
  if (rpcUrl == null || rpcUrl.length === 0) {
    return {
      ok: false,
      gate: { status: "blocked", cause: "simulation_unavailable" },
    };
  }

  const post = args.postRpc ?? postSolanaJsonRpc;
  let blockhash: string;
  let lastValidBlockHeight: bigint;
  try {
    const bh = await post<{
      value: { blockhash: string; lastValidBlockHeight: number | string };
    }>(
      rpcUrl,
      "getLatestBlockhash",
      [{ commitment: "confirmed" }],
      SVM_SIMULATE_RPC_TIMEOUT_MS,
    );
    blockhash = bh.value.blockhash;
    lastValidBlockHeight = BigInt(bh.value.lastValidBlockHeight);
  } catch {
    return {
      ok: false,
      gate: { status: "blocked", cause: "simulation_unavailable" },
    };
  }

  const wire = await buildMayWire({
    stack: args.stack,
    tokenId: args.tokenId,
    intent: args.intent,
    feePayer: args.feePayer,
    sources: args.sources,
    blockhash,
    lastValidBlockHeight,
    derivePda: args.derivePda ?? deriveSvmPda,
  });
  if (!wire.ok) {
    return { ok: false, gate: wire.gate };
  }

  try {
    const result = await post<{ value: SimValue }>(
      rpcUrl,
      "simulateTransaction",
      [
        wire.wireBase64,
        {
          encoding: "base64",
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: "confirmed",
        },
      ],
      SVM_SIMULATE_RPC_TIMEOUT_MS,
    );
    const gate = mapMaySimulateErr(result.value.err);
    return gate.status === "available"
      ? { ok: true, gate }
      : { ok: false, gate };
  } catch {
    return {
      ok: false,
      gate: { status: "blocked", cause: "simulation_unavailable" },
    };
  }
}

/**
 * Both intents for commerce facts. Same fee payer and sources for both.
 */
export async function simulatePassportMayPermissions(args: {
  stack: SvmCommercialActiveStack;
  tokenId: string;
  feePayer: string;
  sources: readonly EncumbranceSourceDecoded[];
  rpcUrl?: string;
  postRpc?: typeof postSolanaJsonRpc;
  derivePda?: SimulatePassportMayDerivePda;
}): Promise<{
  openConsignmentPermission: EncumbrancePermissionGate;
  leaveChainPermission: EncumbrancePermissionGate;
}> {
  const [leave, open] = await Promise.all([
    simulatePassportMay({
      ...args,
      intent: ENCUMBRANCE_INTENT.LeaveChain,
    }),
    simulatePassportMay({
      ...args,
      intent: ENCUMBRANCE_INTENT.OpenConsignment,
    }),
  ]);
  return {
    leaveChainPermission: leave.gate,
    openConsignmentPermission: open.gate,
  };
}

export type MaySimulateReady = {
  kind: "simulate";
  key: string;
  stack: SvmCommercialActiveStack;
  tokenId: string;
  feePayer: string;
  sources: readonly EncumbranceSourceDecoded[];
};

export type MayPermissionsPair = {
  openConsignmentPermission: EncumbrancePermissionGate;
  leaveChainPermission: EncumbrancePermissionGate;
};

const PENDING_MAY_PAIR: MayPermissionsPair = {
  openConsignmentPermission: { status: "blocked", cause: "reads_unresolved" },
  leaveChainPermission: { status: "blocked", cause: "reads_unresolved" },
};

const UNAVAILABLE_MAY_PAIR: MayPermissionsPair = {
  openConsignmentPermission: {
    status: "blocked",
    cause: "simulation_unavailable",
  },
  leaveChainPermission: {
    status: "blocked",
    cause: "simulation_unavailable",
  },
};

export type MaySimulateDecision =
  | { kind: "omit" }
  | { kind: "ready"; key: string; value: MayPermissionsPair }
  | MaySimulateReady;

/**
 * Content fingerprint of encumbrance sources (not object identity).
 * New array instances with the same programId+seedPrefix share a fingerprint.
 */
export function fingerprintMayEncumbranceSources(
  sources: readonly EncumbranceSourceDecoded[],
): string {
  return sources.map((s) => `${s.programId}\0${s.seedPrefix}`).join("\n");
}

/**
 * Full simulation identity — changes exactly when a re-simulate is required.
 * Includes sources + stack passport id (not only depsKey:feePayer).
 */
export function maySimulateIdentityKey(parts: {
  depsKey: string;
  feePayer: string;
  tokenId: string;
  sourcesFingerprint: string;
  stackNamespace: number;
  karPassport: string;
}): string {
  return [
    parts.depsKey,
    parts.feePayer,
    parts.tokenId,
    parts.sourcesFingerprint,
    String(parts.stackNamespace),
    parts.karPassport,
  ].join(":");
}

/**
 * Keep the previous simulate job when the identity key is unchanged so React
 * effect deps see a stable object (sources/stack arrays are rebuilt each memo).
 */
export function retainMaySimulateJob(
  previous: MaySimulateReady | null,
  decision: MaySimulateDecision,
): MaySimulateReady | null {
  if (decision.kind !== "simulate") return null;
  if (previous !== null && previous.key === decision.key) return previous;
  return decision;
}

/**
 * Sync decision for SVM May simulate: omit on non-SVM plan, ready gate when
 * fee payer / config / stack refuse, or simulate when all inputs are present.
 * Hook stays blind to `vm` literals.
 */
export function decideMaySimulate(args: {
  enabled: boolean;
  planVm: "evm" | "svm" | null | undefined;
  planNamespace: number | undefined;
  planTokenId: string | undefined;
  planning: boolean;
  batchPending: boolean;
  account: ActiveAccount;
  depsKey: string;
  configEntry: KeyedEntry | undefined;
  registry?: CommercialRegistry;
}): MaySimulateDecision {
  const feePayerKey =
    args.account.status === "connected" && args.account.vm === "svm"
      ? args.account.address
      : "none";
  const sessionKey = `${args.depsKey}:${feePayerKey}`;

  if (!args.enabled || args.planVm !== "svm") {
    return { kind: "omit" };
  }
  if (args.planning || args.batchPending) {
    return { kind: "ready", key: sessionKey, value: PENDING_MAY_PAIR };
  }
  const fee = resolveMaySimulateFeePayer(args.account);
  if (!fee.ok) {
    return {
      kind: "ready",
      key: sessionKey,
      value: {
        openConsignmentPermission: fee.gate,
        leaveChainPermission: fee.gate,
      },
    };
  }
  const sources = encumbranceSourcesFromConfigEntry(args.configEntry);
  if (sources == null) {
    return { kind: "ready", key: sessionKey, value: PENDING_MAY_PAIR };
  }
  if (args.planNamespace == null || args.planTokenId == null) {
    return { kind: "ready", key: sessionKey, value: UNAVAILABLE_MAY_PAIR };
  }
  const stack = commercialActive(args.planNamespace, args.registry);
  if (stack?.vm !== "svm") {
    return { kind: "ready", key: sessionKey, value: UNAVAILABLE_MAY_PAIR };
  }
  const key = maySimulateIdentityKey({
    depsKey: args.depsKey,
    feePayer: fee.feePayer,
    tokenId: args.planTokenId,
    sourcesFingerprint: fingerprintMayEncumbranceSources(sources),
    stackNamespace: Number(stack.namespace),
    karPassport: stack.karPassport,
  });
  return {
    kind: "simulate",
    key,
    stack,
    tokenId: args.planTokenId,
    feePayer: fee.feePayer,
    sources,
  };
}
