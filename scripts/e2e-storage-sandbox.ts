/**
 * Storage sandbox e2e (issue #100, ADR 0017) — one script, two worlds, one
 * owner path.
 *
 *   pnpm e2e:storage-sandbox            # --sim (default): simulated Turbo
 *   pnpm e2e:storage-sandbox -- --live --app-origin http://127.0.0.1:3000
 *                                       # maintainer: real Turbo + real Next
 *
 * Both worlds drive the same `runNamespace`:
 *
 *   plan → signers → photo+metadata job (photos free by construction) →
 *   photo ids and metadata served by the row gateway → next/image check →
 *   evidence job with a 6 MiB user-signed file → deposit → `creditedTransaction`
 *   → evidence served
 *   (sim: remotePatterns config fact; live: real `/_next/image` on --app-origin).
 *
 * The worlds differ only in the transport they hand to the owners: fetch, the
 * chain ports of the deposit owner, and the wallet. No credit is ever seeded —
 * the deposit is sent by the owner through those ports.
 *
 * Env (live only, names in .env.example; values are never printed):
 *   E2E_STORAGE_EVM_PRIVATE_KEY_<namespace>  one key per EVM namespace (84532, 11155111);
 *                                           live refuses a repeated payer address
 *   E2E_STORAGE_SOLANA_KEYPAIR_PATH         JSON secret-key file for Solana Devnet
 * Env (both worlds, product names): NEXT_PUBLIC_SOLANA_RPC_URL is read by the
 * plan for Solana. It is never invented here — when it is empty the Solana
 * namespace is refused by name.
 *
 * `next/image`:
 *   --sim  asserts the plan gateway host is in `contentImageRemotePatterns()`
 *          and an unconfigured host is not (config fact; no optimizer server).
 *   --live requires `--app-origin` of a running `pnpm build && pnpm start`;
 *          requests the real `/_next/image` for a photo (`200`/`image/*`)
 *          and the same path with an unconfigured host (`400`).
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";

import {
  createKeyPairFromBytes,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  signBytes,
  signTransaction,
  type Transaction,
} from "@solana/kit";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isHex,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { arUriToHttp } from "../lib/storage/ar-gateway.ts";
import {
  createEvmDataItemSigner,
  createMemoryDataItemPublicKeyStore,
  createSvmDataItemSigner,
  type DataItemSignerResult,
  type EvmRawSignMessage,
} from "../lib/storage/data-item-signers.ts";
import { contentImageRemotePatterns } from "../lib/storage/next-image-config.ts";
import {
  createEvmStorageDepositPorts,
  createSvmStorageDepositPorts,
} from "../lib/storage/storage-deposit-ports.ts";
import {
  createSvmSignAndSendPort,
  createSvmSignMessagePort,
} from "../lib/web3/svm-sign-and-send-port.ts";
import { createMemoryStorageDepositRecordStore } from "../lib/storage/storage-deposit-record.ts";
import {
  isStorageDepositRefusal,
  storagePayerAddress,
  type StorageDepositDisclosure,
  type StorageDepositEvmPorts,
  type StorageDepositPorts,
  type StorageDepositSvmPorts,
} from "../lib/storage/storage-deposit.ts";
import {
  isStorageUploadRefusal,
  kargainStorageTags,
  resolveStorageUploadSession,
  runStorageUploadJob,
  storageItemFromJson,
  type StorageUploadItem,
  type StorageUploadJobPorts,
  type StorageUploadProgress,
} from "../lib/storage/storage-upload.ts";
import {
  planStorageUpload,
  storageNamespaceRow,
  storageUploadPlanRefusalMessage,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  type StorageUploadPlan,
} from "../lib/storage/storage-upload-plan.ts";
import {
  decodeTurboSubmitBody,
  TURBO_REQUEST_TIMEOUT_MS,
  turboGetBalance,
  turboGetPriceBytes,
  type TurboFetch,
  type TurboSubmitResult,
} from "../lib/storage/turbo-http.ts";
import { turboFixtureUploadInfo } from "../test/fixtures/turbo/index.ts";
import { STORAGE_MAX_SINGLE_REQUEST_BYTES } from "../lib/storage/storage-service-rows.ts";
import {
  svmActiveAccountFromAddress,
  type ActiveAccount,
} from "../lib/web3/active-account.ts";
import {
  commercialActive,
  evmChainOf,
  type CommercialActiveStack,
} from "../lib/web3/commercial-active.ts";
import { getViemChain } from "../lib/web3/supported-chains.ts";
import {
  fetchProductSvmLatestBlockhash,
} from "../lib/web3/svm-rpc.ts";
import { classifyBytecode } from "../lib/web3/wallet-account.ts";
import {
  createSimulatedTurboFetch,
  createSimulatedTurboWorld,
  setSimulatedPayer,
  simulatedGatewayRead,
  type SimulatedTurboWorld,
} from "../test/helpers/simulated-turbo.ts";

// ---------------------------------------------------------------- constants

const SANDBOX_SERVICE_ID = "turbo-ario-sandbox";
const DEFAULT_NAMESPACES: readonly number[] = [
  84532,
  11155111,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
];

const ENV_EVM_KEY_PREFIX = "E2E_STORAGE_EVM_PRIVATE_KEY_";
const ENV_SOLANA_KEYPAIR = "E2E_STORAGE_SOLANA_KEYPAIR_PATH";
const ENV_SOLANA_RPC = "NEXT_PUBLIC_SOLANA_RPC_URL";
const EVM_LIVE_NAMESPACES = [84532, 11155111] as const;

/**
 * Free-tier parameters from the captured sandbox upload `/info` fixture
 * (ADR 0017 › Context; Acceptance: item over sandbox free tier).
 */
const SANDBOX_FREE_MAX_ITEM_BYTES =
  turboFixtureUploadInfo.freeUploadLimitBytes;
const SANDBOX_FREE_LIFETIME_BYTES =
  turboFixtureUploadInfo.freeTier.lifetimeBytes;
/**
 * User-signed evidence above the per-item free limit and below the single-
 * request ceiling so the deposit owner must send (photos stay free).
 */
const EVIDENCE_BYTES = 6 * 1024 * 1024;
assert.ok(EVIDENCE_BYTES > SANDBOX_FREE_MAX_ITEM_BYTES);
assert.ok(EVIDENCE_BYTES < STORAGE_MAX_SINGLE_REQUEST_BYTES);

/** Live operator wallets: the owner is declined above these deposit amounts. */
const LIVE_MAX_DEPOSIT_BASE_UNITS = {
  evm: 10n ** 16n,
  svm: 100_000_000n,
} as const;

const LIVE_DEPOSIT_WAIT_MS = 15 * 60_000;
const LIVE_GATEWAY_ATTEMPTS = 40;
const LIVE_GATEWAY_DELAY_MS = 5_000;
const IMAGE_WIDTH = 640;
const IMAGE_QUALITY = 75;

// ---------------------------------------------------------------- refusals

/** A named outcome that is not a pass. */
class SandboxRefusal extends Error {
  readonly refusal: string;
  constructor(refusal: string, detail: string) {
    super(detail);
    this.name = "SandboxRefusal";
    this.refusal = refusal;
  }
}

function log(namespace: number | null, message: string): void {
  console.log(namespace == null ? message : `namespace=${namespace} ${message}`);
}

// ---------------------------------------------------------------- photos

/** A real 1x1 PNG. */
const TINY_PNG: Uint8Array = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(8 + data.byteLength + 4);
  out.writeUInt32BE(data.byteLength, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), 8 + data.byteLength);
  return out;
}

/**
 * The same PNG plus one private, safe-to-copy ancillary chunk of zeros before
 * `IEND` — still a valid image, `padBytes` larger.
 */
function paddedPng(padBytes: number): Uint8Array {
  const iendLength = 12;
  const head = TINY_PNG.subarray(0, TINY_PNG.byteLength - iendLength);
  const iend = TINY_PNG.subarray(TINY_PNG.byteLength - iendLength);
  return Uint8Array.from(
    Buffer.concat([
      head,
      pngChunk("kgPd", new Uint8Array(padBytes)),
      iend,
    ]),
  );
}

/** Byte-for-byte compare that ignores Buffer vs Uint8Array brand. */
function assertSameBytes(actual: Uint8Array, expected: Uint8Array, label: string): void {
  assert.equal(actual.byteLength, expected.byteLength, `${label} length`);
  assert.deepEqual(Uint8Array.from(actual), Uint8Array.from(expected), label);
}

// ---------------------------------------------------------------- transport

type GatewayRead = {
  status: number;
  contentType: string | null;
  bytes: Uint8Array;
};
type GatewayReader = (url: string) => Promise<GatewayRead>;

type SubmitAnswer = { txId: string; kind: TurboSubmitResult["kind"] };

/**
 * Records deposit-submit answers via the turbo-http decoder (no second parser).
 * Re-serves the buffered body so the owner still reads the same response.
 */
function recordSubmitAnswers(
  inner: TurboFetch,
  answers: SubmitAnswer[],
  /** Payer / Turbo credit owner — updated once the harness account is known. */
  creditAddress: { current: string },
): TurboFetch {
  return async (input, init) => {
    const res = await inner(input, init);
    const isSubmit =
      (init?.method ?? "GET").toUpperCase() === "POST" &&
      /\/account\/balance\/[^/?]+$/.test(new URL(input).pathname);
    if (!isSubmit) return res;
    const text = await res.text();
    try {
      const reqBody =
        typeof init?.body === "string"
          ? init.body
          : init?.body != null
            ? new TextDecoder().decode(init.body)
            : "{}";
      const txId = String(
        (JSON.parse(reqBody) as { tx_id?: unknown }).tx_id ?? "",
      );
      if (res.status === 404) {
        answers.push({ txId, kind: "notFound" });
      } else if (res.status >= 500 || res.status < 200 || res.status >= 300) {
        answers.push({ txId, kind: "unavailable" });
      } else {
        const decoded = decodeTurboSubmitBody(text, {
          txId,
          creditAddress: creditAddress.current,
        });
        answers.push({ txId, kind: decoded.kind });
      }
    } catch {
      answers.push({ txId: "", kind: "protocol" });
    }
    const bytes = new TextEncoder().encode(text);
    return {
      status: res.status,
      text: async () => text,
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    };
  };
}

/** Real network fetch as a {@link TurboFetch}; the body is buffered once. */
const liveTurboFetch: TurboFetch = async (input, init) => {
  const res = await fetch(input, {
    method: init?.method,
    headers: init?.headers,
    body: init?.body,
    signal: init?.signal,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
  };
};

/** Gateway reads reuse the Turbo transport request bound (same policy owner). */
const liveGatewayReader: GatewayReader = async (url) => {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(TURBO_REQUEST_TIMEOUT_MS),
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    bytes: new Uint8Array(await res.arrayBuffer()),
  };
};

// ---------------------------------------------------------------- wallets

type SvmKeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

/**
 * A local Wallet Standard wallet over one ed25519 key: `solana:signMessage`
 * (data-item signer) and `solana:signAndSendTransaction` (deposit port) — the
 * production owners bind to it exactly as they bind to a browser wallet.
 */
async function createLocalSvmWallet(args: {
  keyPair: SvmKeyPair;
  /** World transport: where a signed transaction goes. */
  submit: (signed: Transaction) => Promise<void>;
}): Promise<{ wallet: Wallet; address: string }> {
  const { keyPair } = args;
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey),
  );
  const account: WalletAccount = {
    address,
    publicKey,
    chains: ["solana:devnet"],
    features: ["solana:signMessage", "solana:signAndSendTransaction"],
  };
  const wallet: Wallet = {
    version: "1.0.0",
    name: "kargain-e2e-local",
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
    chains: ["solana:devnet"],
    accounts: [account],
    features: {
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (
          ...inputs: readonly { account: WalletAccount; message: Uint8Array }[]
        ) =>
          Promise.all(
            inputs.map(async ({ message }) => ({
              signedMessage: message,
              signature: await signBytes(keyPair.privateKey, message),
            })),
          ),
      },
      "solana:signAndSendTransaction": {
        version: "1.0.0",
        signAndSendTransaction: async (
          ...inputs: readonly { transaction: Uint8Array }[]
        ) =>
          Promise.all(
            inputs.map(async ({ transaction }) => {
              const decoded = getTransactionDecoder().decode(transaction);
              const signed = await signTransaction([keyPair], decoded);
              const signature = signed.signatures[address as keyof typeof signed.signatures];
              assert.ok(signature != null, "local wallet produced no signature");
              await args.submit(signed);
              return { signature };
            }),
          ),
      },
    },
  };
  return { wallet, address };
}

/** System-program transfer inside a compiled transaction message. */
function decodeSystemTransfer(tx: Transaction): {
  from: string;
  to: string;
  lamports: bigint;
  blockhash: string;
} {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  assert.ok("instructions" in message, "unexpected transaction message version");
  const ix = message.instructions[0];
  assert.ok(ix != null, "deposit transaction has no instruction");
  const data = ix.data ?? new Uint8Array(0);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  assert.equal(view.getUint32(0, true), 2, "not a system transfer");
  const [fromIndex, toIndex] = ix.accountIndices ?? [];
  assert.ok(fromIndex != null && toIndex != null, "transfer accounts missing");
  const from = message.staticAccounts[fromIndex];
  const to = message.staticAccounts[toIndex];
  assert.ok(from != null && to != null, "transfer accounts unresolved");
  return {
    from,
    to,
    lamports: view.getBigUint64(4, true),
    blockhash: message.lifetimeToken,
  };
}

function evmKeyEnvName(namespace: number): string {
  return `${ENV_EVM_KEY_PREFIX}${namespace}`;
}

function readEvmKeyFromEnv(namespace: number): PrivateKeyAccount {
  const name = evmKeyEnvName(namespace);
  const raw = process.env[name]?.trim() ?? "";
  if (raw.length === 0) {
    throw new SandboxRefusal(
      "missing_env",
      `${name} is empty — live EVM needs one operator key per namespace (name in .env.example)`,
    );
  }
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!isHex(hex, { strict: true }) || hex.length !== 66) {
    throw new SandboxRefusal(
      "bad_env",
      `${name} is not a 32-byte hex private key`,
    );
  }
  return privateKeyToAccount(hex as Hex);
}

/** Refuse a repeated EVM payer across live namespaces before any send. */
function assertDistinctLiveEvmPayers(namespaces: readonly number[]): void {
  const seen = new Map<string, number>();
  for (const namespace of namespaces) {
    if (!EVM_LIVE_NAMESPACES.includes(namespace as (typeof EVM_LIVE_NAMESPACES)[number])) {
      continue;
    }
    const account = readEvmKeyFromEnv(namespace);
    const address = getAddress(account.address);
    const prior = seen.get(address);
    if (prior != null) {
      throw new SandboxRefusal(
        "duplicate_payer",
        `live EVM namespaces ${prior} and ${namespace} share payer ${address}; use one key per namespace`,
      );
    }
    seen.set(address, namespace);
  }
}

/**
 * Live must prove a deposit on the evidence job: the payer's Turbo balance
 * must be below the evidence quote before that owner run.
 */
async function assertPayerBalanceBelowEvidence(args: {
  namespace: number;
  plan: StorageUploadPlan;
  payer: string;
  fetchImpl: TurboFetch;
  evidenceBytes: number;
}): Promise<void> {
  const quote = await turboGetPriceBytes({
    paymentBase: args.plan.paymentBase,
    bytes: args.evidenceBytes,
    fetchImpl: args.fetchImpl,
  });
  if (quote.kind !== "price") {
    throw new SandboxRefusal(
      "quote_unavailable",
      `namespace ${args.namespace}: cannot quote evidence bytes=${args.evidenceBytes} (${quote.kind})`,
    );
  }
  const requiredWinc = quote.winc;

  const balance = await turboGetBalance({
    paymentBase: args.plan.paymentBase,
    token: args.plan.paymentToken,
    address: args.payer,
    fetchImpl: args.fetchImpl,
  });
  if (balance.kind === "unavailable" || balance.kind === "protocol") {
    throw new SandboxRefusal(
      "balance_unavailable",
      `namespace ${args.namespace}: Turbo balance ${balance.kind}`,
    );
  }
  const winc = balance.kind === "zero" ? 0n : balance.winc;
  if (winc >= requiredWinc) {
    throw new SandboxRefusal(
      "payer_already_credited",
      `namespace ${args.namespace} payer ${args.payer} balance ${winc} >= evidence ${requiredWinc}; use a fresh wallet`,
    );
  }
}

async function readSvmKeyPairFromEnv(): Promise<SvmKeyPair> {
  const path = process.env[ENV_SOLANA_KEYPAIR]?.trim() ?? "";
  if (path.length === 0) {
    throw new SandboxRefusal(
      "missing_env",
      `${ENV_SOLANA_KEYPAIR} is empty — live Solana needs the keypair file path (name in .env.example)`,
    );
  }
  let bytes: Uint8Array;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 64 ||
      !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ) {
      throw new Error("not a 64-byte secret key array");
    }
    bytes = Uint8Array.from(parsed as number[]);
  } catch {
    throw new SandboxRefusal(
      "bad_env",
      `${ENV_SOLANA_KEYPAIR} does not point at a readable Solana JSON keypair file`,
    );
  }
  return createKeyPairFromBytes(bytes);
}

// ---------------------------------------------------------------- harness

/** What a world hands the owners; everything else is the same code. */
type Harness = {
  mode: "sim" | "live";
  account: Extract<ActiveAccount, { status: "connected" }>;
  evmSignMessage?: EvmRawSignMessage;
  svmWallet?: Wallet;
  depositPorts: StorageDepositPorts;
  /** Real or simulated payment/upload transport, recording submit answers. */
  fetchImpl: TurboFetch;
  readGateway: GatewayReader;
  jobPorts: StorageUploadJobPorts;
  /** Tx ids the deposit owner broadcast through the chain ports. */
  sentTxIds: string[];
  submitAnswers: SubmitAnswer[];
  gatewayAttempts: number;
  gatewayDelayMs: number;
  /** Sim only: nothing may exist before the owner runs. */
  assertUntouched: () => void;
  /** Sim only: world-side proof of what the owner did. */
  assertWorld: () => void;
};

function disclosureLogger(
  namespace: number,
  cap?: bigint,
): (d: StorageDepositDisclosure) => Promise<boolean> {
  return async (d) => {
    log(
      namespace,
      `deposit disclosure: ${d.amountBaseUnits} base units of ${d.token} → ${d.recipient} (payer ${d.payer}, shortfall ${d.shortfallWinc} winc)`,
    );
    if (cap != null && d.amountBaseUnits > cap) {
      log(namespace, `deposit above the live cap ${cap}; declined`);
      return false;
    }
    return true;
  };
}

const IMMEDIATE_LOCKS = {
  request: <T>(_name: string, run: () => Promise<T>): Promise<T> => run(),
};

// -------- sim

async function buildSimHarness(
  stack: CommercialActiveStack,
  plan: StorageUploadPlan,
): Promise<Harness> {
  const namespace = Number(stack.namespace);
  const w: SimulatedTurboWorld = createSimulatedTurboWorld({
    addresses: { [plan.paymentToken]: plan.pinnedDepositAddress },
    paymentBase: plan.paymentBase,
    uploadBase: plan.uploadBase,
    gatewayBase: plan.readGateways[0]!,
    freeMaxItemBytes: SANDBOX_FREE_MAX_ITEM_BYTES,
    initialFreeBytes: SANDBOX_FREE_LIFETIME_BYTES,
    serviceConfirmations: 1,
  });
  const submitAnswers: SubmitAnswer[] = [];
  const sentTxIds: string[] = [];
  const creditAddress = { current: "" };
  const fetchImpl = recordSubmitAnswers(
    createSimulatedTurboFetch(w),
    submitAnswers,
    creditAddress,
  );
  const store = createMemoryStorageDepositRecordStore();
  const approveDeposit = disclosureLogger(namespace);

  const common = {
    fetchImpl,
    locks: IMMEDIATE_LOCKS,
    store,
    approveDeposit,
  } satisfies StorageDepositPorts;

  const shared = {
    mode: "sim",
    fetchImpl,
    readGateway: async (url: string) => simulatedGatewayRead(w, url),
    jobPorts: { sleep: async () => {} } satisfies StorageUploadJobPorts,
    sentTxIds,
    submitAnswers,
    gatewayAttempts: 1,
    gatewayDelayMs: 0,
    assertUntouched: () => {
      assert.equal(w.txs.size, 0, "sim chain must start empty");
      assert.equal(w.balances.size, 0, "sim must not be seeded with credit");
      assert.equal(w.stored.size, 0, "sim must start with nothing stored");
    },
    assertWorld: () => {
      assert.equal(
        w.txs.size,
        1,
        "exactly one deposit tx reaches the sim chain, sent by the owner",
      );
      // Photos + metadata + evidence: at least three top-level posts.
      assert.ok(w.charged.size >= 3, "photos, metadata, and evidence are posted");
      for (const [id, n] of w.charged) {
        assert.equal(n, 1, `item ${id} charged once`);
      }
      assert.equal(w.balances.size, 1, "sim credit exists for the payer only");
    },
  } as const;

  if (stack.vm === "evm") {
    const local = privateKeyToAccount(generatePrivateKey());
    const payer = storagePayerAddress({
      status: "connected",
      vm: "evm",
      address: local.address,
      namespace: stack.namespace,
      chainId: stack.chainId,
    });
    creditAddress.current = payer;
    setSimulatedPayer(w, payer);
    const nonces = new Map<string, number>();
    const sent: Array<{
      hash: `0x${string}`;
      payer: string;
      nonce: number;
      to: string;
      value: bigint;
    }> = [];
    const evm: StorageDepositEvmPorts = {
      switchChain: async () => {},
      readAccountKind: async () => ({ ok: true, kind: "eoa" }),
      readPendingNonce: async ({ payer }) => nonces.get(payer.toLowerCase()) ?? 0,
      sendNative: async ({ to, value }) => {
        const payer = local.address;
        const nonce = nonces.get(payer.toLowerCase()) ?? 0;
        nonces.set(payer.toLowerCase(), nonce + 1);
        const hash = `0x${randomBytes(32).toString("hex")}` as const;
        w.txs.set(hash, {
          hash,
          from: payer,
          to,
          value,
          confirmations: 2,
          status: "success",
        });
        sent.push({ hash, payer, nonce, to, value });
        sentTxIds.push(hash);
        return hash;
      },
      findDepositTx: async ({ payer, fromNonce, to, value, excluded }) => {
        const found = sent.find(
          (s) =>
            s.payer.toLowerCase() === payer.toLowerCase() &&
            s.nonce >= fromNonce &&
            s.to.toLowerCase() === to.toLowerCase() &&
            s.value === value &&
            !excluded.includes(s.hash),
        );
        return found != null
          ? { kind: "found", hash: found.hash }
          : { kind: "none", pendingViewEmpty: true };
      },
      confirm: async ({ txHash }) =>
        w.txs.get(txHash)?.status === "success"
          ? { kind: "landed", hash: txHash }
          : { kind: "pending" },
    };
    return {
      ...shared,
      account: {
        status: "connected",
        vm: "evm",
        address: local.address,
        namespace: stack.namespace,
        chainId: stack.chainId,
      },
      evmSignMessage: ({ message }) => local.signMessage({ message }),
      depositPorts: { ...common, evm },
      jobPorts: {
        ...shared.jobPorts,
        createSigner: () => evmSigner(local, namespace, async () => ({ ok: true, kind: "eoa" })),
      },
    };
  }

  // SVM
  const keyPair = await generateKeyPair();
  const svmSent: Array<{
    signature: string;
    payer: string;
    to: string;
    lamports: bigint;
    blockhash: string;
  }> = [];
  let blockhashCounter = 0;
  const { wallet, address } = await createLocalSvmWallet({
    keyPair,
    submit: async (signed) => {
      const t = decodeSystemTransfer(signed);
      const signatureBytes = Object.values(signed.signatures)[0];
      assert.ok(signatureBytes != null);
      const signature = getBase58Decoder().decode(signatureBytes);
      w.txs.set(signature, {
        hash: signature,
        from: t.from,
        to: t.to,
        value: t.lamports,
        confirmations: 2,
        status: "success",
      });
      svmSent.push({
        signature,
        payer: t.from,
        to: t.to,
        lamports: t.lamports,
        blockhash: t.blockhash,
      });
      sentTxIds.push(signature);
    },
  });
  creditAddress.current = address;
  setSimulatedPayer(w, address);
  const signAndSend = createSvmSignAndSendPort(wallet);
  assert.ok(signAndSend.ok, "local wallet must bind the sign-and-send port");
  const base = createSvmStorageDepositPorts({
    stack,
    signAndSend: signAndSend.port,
  });
  const svm: StorageDepositSvmPorts = {
    signAndSend: base.signAndSend,
    fetchBlockhash: async () => {
      blockhashCounter += 1;
      const bytes = new Uint8Array(32);
      bytes.set(randomBytes(31));
      bytes[31] = blockhashCounter;
      return {
        ok: true,
        value: {
          blockhash: getBase58Decoder().decode(bytes),
          lastValidBlockHeight: 1_150n,
        },
      };
    },
    confirmFinalized: {
      confirmSubmission: async (submission) =>
        w.txs.get(submission.signature)?.status === "success"
          ? { kind: "landed_ok", signature: submission.signature, slot: 1_000n }
          : { kind: "status_unknown", signature: submission.signature },
    },
    readFinalizedBlockHeight: async () => 1_000n,
    findDepositSignature: async ({ payer, blockhash, to, lamports, excluded }) => {
      const found = svmSent.find(
        (s) =>
          s.payer === payer &&
          s.blockhash === blockhash &&
          s.to === to &&
          s.lamports === lamports &&
          !excluded.includes(s.signature),
      );
      return found != null
        ? { kind: "found", signature: found.signature }
        : { kind: "none" };
    },
  };
  return {
    ...shared,
    account: svmActiveAccountFromAddress(address),
    svmWallet: wallet,
    depositPorts: { ...common, svm },
    jobPorts: {
      ...shared.jobPorts,
      createSigner: async () => {
        const bound = createSvmSignMessagePort(wallet, address);
        assert.ok(bound.ok, "local wallet must bind solana:signMessage");
        return createSvmDataItemSigner(bound.port);
      },
    },
  };
}

// -------- live

async function buildLiveHarness(
  stack: CommercialActiveStack,
  plan: StorageUploadPlan,
): Promise<Harness> {
  const namespace = Number(stack.namespace);
  const submitAnswers: SubmitAnswer[] = [];
  const sentTxIds: string[] = [];
  const creditAddress = { current: "" };
  const fetchImpl = recordSubmitAnswers(
    liveTurboFetch,
    submitAnswers,
    creditAddress,
  );
  const shared = {
    mode: "live",
    fetchImpl,
    readGateway: liveGatewayReader,
    sentTxIds,
    submitAnswers,
    gatewayAttempts: LIVE_GATEWAY_ATTEMPTS,
    gatewayDelayMs: LIVE_GATEWAY_DELAY_MS,
    assertUntouched: () => {},
    assertWorld: () => {},
  } as const;
  const common = {
    fetchImpl,
    locks: IMMEDIATE_LOCKS,
    store: createMemoryStorageDepositRecordStore(),
  } satisfies StorageDepositPorts;
  const jobPorts: StorageUploadJobPorts = {
    depositWaitMs: LIVE_DEPOSIT_WAIT_MS,
  };

  if (stack.vm === "evm") {
    const local = readEvmKeyFromEnv(namespace);
    creditAddress.current = getAddress(local.address);
    const chain = getViemChain(evmChainOf(stack));
    const publicClient = createPublicClient({
      chain,
      transport: http(plan.rpcUrl),
    });
    const walletClient = createWalletClient({
      account: local,
      chain,
      transport: http(plan.rpcUrl),
    });
    const ports = createEvmStorageDepositPorts({
      getClient: () => publicClient,
      switchChain: async () => {},
      sendNative: async ({ to, value }) => {
        const hash = await walletClient.sendTransaction({
          account: local,
          chain,
          to,
          value,
        });
        sentTxIds.push(hash);
        return hash;
      },
    });
    const readAccountKind: NonNullable<StorageDepositEvmPorts["readAccountKind"]> =
      async (_chainId, address) => {
        try {
          return {
            ok: true,
            kind: classifyBytecode(await publicClient.getCode({ address })),
          };
        } catch {
          return { ok: false, cause: "read_failed" };
        }
      };
    return {
      ...shared,
      account: {
        status: "connected",
        vm: "evm",
        address: local.address,
        namespace: stack.namespace,
        chainId: stack.chainId,
      },
      evmSignMessage: ({ message }) => local.signMessage({ message }),
      depositPorts: {
        ...common,
        approveDeposit: disclosureLogger(namespace, LIVE_MAX_DEPOSIT_BASE_UNITS.evm),
        evm: { ...ports, readAccountKind },
      },
      jobPorts: {
        ...jobPorts,
        createSigner: () => evmSigner(local, namespace, readAccountKind),
      },
    };
  }

  const keyPair = await readSvmKeyPairFromEnv();
  const { wallet, address } = await createLocalSvmWallet({
    keyPair,
    submit: async (signed) => {
      const signature = Object.values(signed.signatures)[0];
      assert.ok(signature != null);
      const sent = await postSvmJsonRpc<string>(plan.rpcUrl, "sendTransaction", [
        getBase64EncodedWireTransaction(signed),
        { encoding: "base64", preflightCommitment: "confirmed" },
      ]);
      assert.equal(sent, getBase58Decoder().decode(signature));
      sentTxIds.push(sent);
    },
  });
  creditAddress.current = address;
  const signAndSend = createSvmSignAndSendPort(wallet);
  assert.ok(signAndSend.ok, "local wallet must bind the sign-and-send port");
  const svm = createSvmStorageDepositPorts({
    stack,
    signAndSend: signAndSend.port,
  });
  return {
    ...shared,
    account: svmActiveAccountFromAddress(address),
    svmWallet: wallet,
    depositPorts: {
      ...common,
      approveDeposit: disclosureLogger(namespace, LIVE_MAX_DEPOSIT_BASE_UNITS.svm),
      // The product RPC ports are the ones the browser uses; the plan has
      // already refused when NEXT_PUBLIC_SOLANA_RPC_URL is empty.
      svm: { ...svm, fetchBlockhash: () => fetchProductSvmLatestBlockhash() },
    },
    jobPorts: {
      ...jobPorts,
      createSigner: async () => {
        const bound = createSvmSignMessagePort(wallet, address);
        assert.ok(bound.ok, "local wallet must bind solana:signMessage");
        return createSvmDataItemSigner(bound.port);
      },
    },
  };
}

async function postSvmJsonRpc<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as {
    result?: T;
    error?: { message?: string };
  };
  if (body.result === undefined) {
    throw new Error(
      `Solana RPC ${method} failed: ${body.error?.message ?? res.status}`,
    );
  }
  return body.result;
}

function evmSigner(
  local: PrivateKeyAccount,
  namespace: number,
  readAccountKind: NonNullable<StorageDepositEvmPorts["readAccountKind"]>,
): Promise<DataItemSignerResult> {
  return createEvmDataItemSigner({
    address: local.address,
    namespace,
    signMessage: ({ message }) => local.signMessage({ message }),
    readAccountKind,
    publicKeyStore: createMemoryDataItemPublicKeyStore(),
  });
}

// ---------------------------------------------------------------- next/image

/** Public Next optimizer path — no private `next/dist` imports. */
const IMAGE_PATH = "/_next/image";

/** The URL path `next/image` requests for `src`. */
function nextImagePathFor(src: string): string {
  return `${IMAGE_PATH}?url=${encodeURIComponent(src)}&w=${IMAGE_WIDTH}&q=${IMAGE_QUALITY}`;
}

function hostnameInRemotePatterns(hostname: string): boolean {
  return contentImageRemotePatterns().some((p) => p.hostname === hostname);
}

/** --sim: plan gateway is allowed; an unconfigured host is not. No server. */
function assertSimNextImageConfig(gatewayBase: string, namespace: number): void {
  const gatewayHost = new URL(gatewayBase).hostname;
  assert.ok(
    hostnameInRemotePatterns(gatewayHost),
    `sim: plan gateway host ${gatewayHost} must be in contentImageRemotePatterns()`,
  );
  assert.equal(
    hostnameInRemotePatterns("unconfigured.example"),
    false,
    "sim: unconfigured.example must not be in contentImageRemotePatterns()",
  );
  log(
    namespace,
    `next/image config gateway=${gatewayHost} allowed unconfigured=denied`,
  );
}

/**
 * --live: hit a running Next app's real `/_next/image` (pnpm build && pnpm start).
 */
async function assertLiveNextImage(
  appOrigin: string,
  photoUrl: string,
  namespace: number,
): Promise<void> {
  const origin = appOrigin.replace(/\/$/, "");
  const imagePath = nextImagePathFor(photoUrl);
  const res = await fetch(`${origin}${imagePath}`);
  const type = res.headers.get("content-type") ?? "";
  assert.equal(res.status, 200, `live next/image ${imagePath}`);
  assert.match(type, /^image\//, "live next/image content type");
  log(namespace, `next/image ${imagePath} status=${res.status} type=${type}`);

  const deniedPath = nextImagePathFor("https://unconfigured.example/photo.png");
  const denied = await fetch(`${origin}${deniedPath}`);
  assert.equal(
    denied.status,
    400,
    "live negative control: Next refuses an unconfigured host",
  );
}

// ---------------------------------------------------------------- run

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function readGatewayWhenServed(
  harness: Harness,
  url: string,
): Promise<GatewayRead> {
  let last: GatewayRead | null = null;
  for (let attempt = 0; attempt < harness.gatewayAttempts; attempt++) {
    last = await harness.readGateway(url);
    if (last.status === 200) return last;
    await sleepMs(harness.gatewayDelayMs);
  }
  assert.fail(`gateway did not serve ${url} (last status ${last?.status})`);
}

const PNG_TYPE = /^image\/png\b/;

async function runNamespace(
  mode: "sim" | "live",
  namespace: number,
  appOrigin: string | null,
): Promise<"passed" | "refused"> {
  // Sandbox row: refuse anything the sandbox does not serve.
  const row = storageNamespaceRow(namespace);
  if (row == null || row.serviceId !== SANDBOX_SERVICE_ID) {
    throw new SandboxRefusal(
      "no_sandbox_row",
      `namespace ${namespace} has no ${SANDBOX_SERVICE_ID} storage row`,
    );
  }
  const stack = commercialActive(namespace);
  if (stack == null) {
    throw new SandboxRefusal(
      "not_commercial_active",
      `namespace ${namespace} is not commercial-active`,
    );
  }

  // 1. plan
  const planned = planStorageUpload(stack);
  if (!planned.ok) {
    const detail = `${planned.cause} — ${storageUploadPlanRefusalMessage(planned.cause)}`;
    if (planned.cause === "no_rpc" && stack.vm === "svm") {
      // Named absence — never invent NEXT_PUBLIC_SOLANA_RPC_URL. EVM namespaces
      // still exercise the full owner path for Evidence.
      log(
        namespace,
        `refusal=no_rpc (${ENV_SOLANA_RPC} empty; never invented): ${detail}`,
      );
      return "refused";
    }
    if (namespace === 11155111) {
      log(namespace, `refusal=${planned.cause} token=${row.paymentToken} (ethereum named): ${detail}`);
      return "refused";
    }
    throw new SandboxRefusal(planned.cause, detail);
  }
  const { plan } = planned;
  log(
    namespace,
    `plan service=${plan.serviceId} token=${plan.paymentToken} upload=${plan.uploadBase} gateway=${plan.readGateways[0]}`,
  );

  const harness =
    mode === "sim"
      ? await buildSimHarness(stack, plan)
      : await buildLiveHarness(stack, plan);
  harness.assertUntouched();

  // 2. signers: the session binds the wallet; the job's signer is logged when made.
  const session = resolveStorageUploadSession({
    account: harness.account,
    evmSignMessage: harness.evmSignMessage,
    svmWallet: harness.svmWallet,
    depositPorts: harness.depositPorts,
  });
  assert.equal(Number(session.stack.namespace), namespace);
  log(namespace, `payer ${storagePayerAddress(session.account)} mode=${mode}`);

  // Photos stay under the free-item ceiling (product encoder budget).
  // Distinct payloads so one throwaway key yields two ids (ANS-104 id = signature digest).
  const secondPhotoBytes = paddedPng(64);
  const photos: StorageUploadItem[] = [
    { data: TINY_PNG, contentType: "image/png" },
    { data: secondPhotoBytes, contentType: "image/png" },
  ];
  const evidenceBytes = paddedPng(EVIDENCE_BYTES);

  const baseCreateSigner = harness.jobPorts.createSigner;
  const jobPorts = {
    ...harness.jobPorts,
    createSigner: async () => {
      const made = baseCreateSigner != null ? await baseCreateSigner() : null;
      assert.ok(made != null, "world must provide the signer for this account");
      assert.ok(made.ok, `signer refused: ${made.ok ? "" : made.cause}`);
      log(namespace, `signer type=${made.signer.signatureType}`);
      return made;
    },
  } satisfies StorageUploadJobPorts;

  const onProgress =
    (label: string) =>
    (p: StorageUploadProgress): void => {
      if (p.kind === "photos") {
        log(namespace, `${label} post photos ${p.current}/${p.total}`);
        return;
      }
      if (p.kind === "metadata") {
        log(namespace, `${label} post metadata`);
        return;
      }
      const tx = p.txId != null && p.txId.length > 0 ? ` tx=${p.txId}` : "";
      log(
        namespace,
        `${label} credit_wait awaited=${p.awaited} elapsedMs=${p.elapsedMs}${tx}`,
      );
    };

  // 3. Photo + metadata job — photos free by construction; metadata usually free.
  const result = await runStorageUploadJob({
    session,
    photos,
    buildItems: (photoUris) => [
      storageItemFromJson(
        { app: "kargain", kind: "sandbox-e2e", namespace, photos: photoUris },
        kargainStorageTags({ type: "sandbox-e2e", version: "1" }),
      ),
    ],
    onProgress: onProgress("photos+meta"),
    onDepositNotice: (n) => log(namespace, `deposit notice: ${n.cause}`),
    ports: jobPorts,
  });
  assert.equal(result.photoUris.length, photos.length);
  assert.equal(result.uris.length, 1);
  for (const uri of [...result.photoUris, ...result.uris]) {
    assert.match(uri, /^ar:\/\/[A-Za-z0-9_-]{43}$/, "ANS-104 id");
  }
  log(namespace, `photos+meta creditPath=${result.creditPath}`);

  // 4. Photo ids and metadata served by the row gateway.
  const gatewayBase = plan.readGateways[0]!;
  const urls = new Map<string, string>();
  for (const uri of [...result.photoUris, ...result.uris]) {
    const http = arUriToHttp(uri, namespace);
    assert.equal(
      http,
      `${gatewayBase}/${uri.slice("ar://".length)}`,
      "arUriToHttp must resolve to the row gateway (unset ARWEAVE_GATEWAY / NEXT_PUBLIC_ARWEAVE_GATEWAY)",
    );
    urls.set(uri, http);
  }
  const served = new Map<string, GatewayRead>();
  for (const [uri, url] of urls) {
    const got = await readGatewayWhenServed(harness, url);
    served.set(uri, got);
    log(namespace, `item=${uri.slice(5)} gateway=${gatewayBase} status=${got.status} type=${got.contentType ?? "-"}`);
  }
  const [firstPhoto, secondPhoto] = result.photoUris as [string, string];
  assertSameBytes(served.get(firstPhoto)!.bytes, TINY_PNG, "first photo bytes");
  assertSameBytes(served.get(secondPhoto)!.bytes, photos[1]!.data, "second photo bytes");
  assert.match(served.get(firstPhoto)!.contentType ?? "", PNG_TYPE);
  assert.notEqual(firstPhoto, secondPhoto, "two photos must have distinct ids");
  const metadata = JSON.parse(
    new TextDecoder().decode(served.get(result.uris[0]!)!.bytes),
  ) as { photos?: unknown };
  assert.deepEqual(metadata.photos, result.photoUris, "metadata names the photo ids");
  const unknown = await harness.readGateway(`${gatewayBase}/${"A".repeat(43)}`);
  assert.notEqual(unknown.status, 200, "an unknown id must not be served");

  // 5. next/image — sim: config fact; live: real optimizer on --app-origin.
  const photoUrl = urls.get(firstPhoto)!;
  if (mode === "sim") {
    assertSimNextImageConfig(gatewayBase, namespace);
  } else {
    assert.ok(
      appOrigin != null && appOrigin.length > 0,
      "--live requires --app-origin <origin> of a running Next build",
    );
    await assertLiveNextImage(appOrigin, photoUrl, namespace);
  }

  // 6. Evidence job — user-signed file over the free-item limit drives a deposit.
  if (mode === "live") {
    await assertPayerBalanceBelowEvidence({
      namespace,
      plan,
      payer: storagePayerAddress(session.account),
      fetchImpl: harness.fetchImpl,
      evidenceBytes: evidenceBytes.byteLength,
    });
  }
  const evidenceItem: StorageUploadItem = {
    data: evidenceBytes,
    contentType: "image/png",
    tags: kargainStorageTags({ type: "sandbox-e2e-evidence", version: "1" }),
  };
  const evidence = await runStorageUploadJob({
    session,
    buildItems: () => [evidenceItem],
    onProgress: onProgress("evidence"),
    onDepositNotice: (n) => log(namespace, `deposit notice: ${n.cause}`),
    ports: jobPorts,
  });
  assert.equal(evidence.uris.length, 1);
  log(namespace, `evidence creditPath=${evidence.creditPath}`);
  assert.equal(
    evidence.creditPath,
    "deposited",
    `Acceptance requires a deposit for a user-signed item over the free-tier limit; owner reported creditPath=${evidence.creditPath}`,
  );
  assert.ok(
    harness.sentTxIds.length >= 1,
    `creditPath=deposited but the deposit owner sent no tx (submit answers: ${JSON.stringify(harness.submitAnswers.map((a) => a.kind))})`,
  );
  const credited = harness.submitAnswers.filter(
    (a) =>
      a.kind === "creditedTransaction" && harness.sentTxIds.includes(a.txId),
  );
  assert.ok(
    credited.length >= 1,
    `no creditedTransaction for an owner-sent deposit (answers: ${JSON.stringify(harness.submitAnswers.map((a) => a.kind))})`,
  );
  log(namespace, `deposit=${credited[0]!.txId} kind=creditedTransaction`);

  const evidenceUri = evidence.uris[0]!;
  const evidenceUrl = arUriToHttp(evidenceUri, namespace)!;
  assert.equal(evidenceUrl, `${gatewayBase}/${evidenceUri.slice("ar://".length)}`);
  const evidenceServed = await readGatewayWhenServed(harness, evidenceUrl);
  assertSameBytes(evidenceServed.bytes, evidenceBytes, "evidence bytes");
  log(
    namespace,
    `item=${evidenceUri.slice(5)} gateway=${gatewayBase} status=${evidenceServed.status} type=${evidenceServed.contentType ?? "-"}`,
  );

  harness.assertWorld();
  return "passed";
}

// ---------------------------------------------------------------- cli

function parseArgs(argv: readonly string[]): {
  mode: "sim" | "live";
  namespaces: number[];
  appOrigin: string | null;
} {
  let sim = false;
  let live = false;
  let appOrigin: string | null = null;
  const namespaces: number[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--sim") sim = true;
    else if (arg === "--live") live = true;
    else if (arg === "--app-origin") {
      const value = argv[i + 1];
      if (value == null || value.startsWith("--")) {
        throw new Error("--app-origin requires a URL (e.g. http://127.0.0.1:3000)");
      }
      appOrigin = value;
      i += 1;
    } else if (arg.startsWith("--app-origin=")) {
      appOrigin = arg.slice("--app-origin=".length);
      if (appOrigin.length === 0) {
        throw new Error("--app-origin requires a URL (e.g. http://127.0.0.1:3000)");
      }
    } else if (arg === "--") continue;
    else if (/^\d+$/.test(arg)) namespaces.push(Number(arg));
    else {
      throw new Error(
        `unknown argument ${arg} (use --sim | --live | --app-origin <url> | <namespace>…)`,
      );
    }
  }
  if (sim && live) throw new Error("--sim and --live are exclusive");
  if (live && (appOrigin == null || appOrigin.length === 0)) {
    throw new Error("--live requires --app-origin <origin> of a running Next build");
  }
  if (!live && appOrigin != null) {
    throw new Error("--app-origin is only valid with --live");
  }
  return {
    mode: live ? "live" : "sim",
    namespaces: namespaces.length > 0 ? namespaces : [...DEFAULT_NAMESPACES],
    appOrigin,
  };
}

function describeFailure(err: unknown): string {
  if (err instanceof SandboxRefusal) {
    return `refused(${err.refusal}): ${err.message}`;
  }
  if (isStorageDepositRefusal(err)) {
    return `deposit refused (${err.depositCause}): ${err.message}`;
  }
  if (isStorageUploadRefusal(err)) {
    return `upload refused (${err.uploadCause}): ${err.message}`;
  }
  return `failed: ${err instanceof Error ? err.message : String(err)}`;
}

async function main(): Promise<void> {
  const { mode, namespaces, appOrigin } = parseArgs(process.argv.slice(2));
  log(
    null,
    `e2e:storage-sandbox mode=${mode} namespaces=${namespaces.join(",")}${
      appOrigin != null ? ` appOrigin=${appOrigin}` : ""
    }`,
  );

  if (mode === "live") {
    assertDistinctLiveEvmPayers(namespaces);
  }

  const outcomes: Array<{ namespace: number; outcome: string }> = [];
  let failed = false;
  for (const namespace of namespaces) {
    try {
      outcomes.push({
        namespace,
        outcome: await runNamespace(mode, namespace, appOrigin),
      });
    } catch (err) {
      failed = true;
      log(namespace, describeFailure(err));
      outcomes.push({ namespace, outcome: "failed" });
    }
  }

  const passed = outcomes.filter((o) => o.outcome === "passed").length;
  log(null, `summary ${outcomes.map((o) => `${o.namespace}=${o.outcome}`).join(" ")}`);
  if (failed || passed === 0) {
    console.error("e2e:storage-sandbox FAILED");
    process.exit(1);
  }
  log(null, `e2e:storage-sandbox ok mode=${mode}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
