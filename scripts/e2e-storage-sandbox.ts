/**
 * Storage sandbox e2e (issue #100, ADR 0017) — one script, two worlds, one
 * owner path.
 *
 *   pnpm e2e:storage-sandbox            # --sim (default): simulated Turbo
 *   pnpm e2e:storage-sandbox -- --live  # maintainer: real Turbo sandbox + wallets
 *
 * Both worlds drive the same `runNamespace`:
 *
 *   plan → signers → upload job → deposit through `ensureStorageCredit` for an
 *   item above the sandbox free tier → `creditedTransaction` → bundle and
 *   metadata posted → ids served by the row gateway → the `next/image` URL for
 *   an inner photo id answers `200` with an `image/*` type.
 *
 * The worlds differ only in the transport they hand to the owners: fetch, the
 * chain ports of the deposit owner, and the wallet. No credit is ever seeded —
 * the deposit is sent by the owner through those ports.
 *
 * Env (live only, names in .env.example; values are never printed):
 *   E2E_STORAGE_EVM_PRIVATE_KEY       signs items and pays the deposit on 84532 / 11155111
 *   E2E_STORAGE_SOLANA_KEYPAIR_PATH   JSON secret-key file for Solana Devnet
 * Env (both worlds, product names): NEXT_PUBLIC_SOLANA_RPC_URL is read by the
 * plan for Solana. It is never invented here — when it is empty the Solana
 * namespace is refused by name.
 *
 * `next/image`: the URL is built by Next's own default loader against the
 * product `next.config.ts` image config (an unconfigured host throws there).
 * No Next server runs in this script; a local HTTP endpoint answers
 * `/_next/image` with the optimizer's request contract (allow-listed remote
 * pattern, allowed width / quality, upstream must be `image/*`) over the
 * world's gateway, and passes the bytes through without transcoding.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { crc32 } from "node:zlib";

import nextImageLoaderModule from "next/dist/shared/lib/image-loader";
import { imageConfigDefault } from "next/dist/shared/lib/image-config";
import { hasRemoteMatch } from "next/dist/shared/lib/match-remote-pattern";

/** CJS interop: the loader may be double-wrapped under `default`. */
const defaultImageLoader: (args: {
  config: unknown;
  src: string;
  width: number;
  quality: number;
}) => string = (() => {
  const mod = nextImageLoaderModule as
    | ((args: {
        config: unknown;
        src: string;
        width: number;
        quality: number;
      }) => string)
    | { default: unknown };
  if (typeof mod === "function") return mod;
  const inner = (mod as { default: unknown }).default;
  if (typeof inner === "function") {
    return inner as (args: {
      config: unknown;
      src: string;
      width: number;
      quality: number;
    }) => string;
  }
  if (
    inner != null &&
    typeof inner === "object" &&
    typeof (inner as { default: unknown }).default === "function"
  ) {
    return (inner as {
      default: (args: {
        config: unknown;
        src: string;
        width: number;
        quality: number;
      }) => string;
    }).default;
  }
  throw new Error("next/dist/shared/lib/image-loader export is not a function");
})();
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

import nextConfig from "../next.config.ts";
import { arUriToHttp } from "../lib/storage/ar-gateway.ts";
import {
  createEvmDataItemSigner,
  createMemoryDataItemPublicKeyStore,
  createSvmDataItemSigner,
  type DataItemSignerResult,
  type EvmRawSignMessage,
} from "../lib/storage/data-item-signers.ts";
import {
  createEvmStorageDepositPorts,
  createSvmStorageDepositPorts,
} from "../lib/storage/storage-deposit-ports.ts";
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
} from "../lib/storage/storage-upload.ts";
import {
  planStorageUpload,
  storageNamespaceRow,
  storageUploadPlanRefusalMessage,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  type StorageUploadPlan,
} from "../lib/storage/storage-upload-plan.ts";
import type { TurboFetch } from "../lib/storage/turbo-http.ts";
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

const ENV_EVM_KEY = "E2E_STORAGE_EVM_PRIVATE_KEY";
const ENV_SOLANA_KEYPAIR = "E2E_STORAGE_SOLANA_KEYPAIR_PATH";
const ENV_SOLANA_RPC = "NEXT_PUBLIC_SOLANA_RPC_URL";

/** Sim free tier: a single item up to this size is free (Turbo's is ~105 KiB). */
const SIM_FREE_MAX_ITEM_BYTES = 105 * 1024;
/**
 * The padded photo makes the bundle several times the free tier in both
 * worlds, so the job needs a credit and the deposit owner must send one.
 */
const PADDED_PHOTO_BYTES = 512 * 1024;
assert.ok(PADDED_PHOTO_BYTES > SIM_FREE_MAX_ITEM_BYTES);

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

type SubmitAnswer = { txId: string; status: string };

/**
 * Records the service's answer to every deposit submission the owner makes
 * (`POST /account/balance/{token}`) — the observation of `creditedTransaction`.
 */
function recordSubmitAnswers(
  inner: TurboFetch,
  answers: SubmitAnswer[],
): TurboFetch {
  return async (input, init) => {
    const res = await inner(input, init);
    const isSubmit =
      (init?.method ?? "GET").toUpperCase() === "POST" &&
      /\/account\/balance\/[^/?]+$/.test(new URL(input).pathname);
    if (isSubmit) {
      try {
        const body =
          typeof init?.body === "string"
            ? init.body
            : new TextDecoder().decode(init?.body);
        const txId = String(
          (JSON.parse(body) as { tx_id?: unknown }).tx_id ?? "",
        );
        const status = String(
          (JSON.parse(await res.text()) as { status?: unknown }).status ?? "",
        );
        answers.push({ txId, status });
      } catch {
        /* the answer is advisory for the record only */
      }
    }
    return res;
  };
}

/** Real network fetch as a {@link TurboFetch}; the body is buffered once. */
const liveTurboFetch: TurboFetch = async (input, init) => {
  const res = await fetch(input, {
    method: init?.method,
    headers: init?.headers,
    body: init?.body,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
  };
};

const liveGatewayReader: GatewayReader = async (url) => {
  const res = await fetch(url, { redirect: "follow" });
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

function readEvmKeyFromEnv(): PrivateKeyAccount {
  const raw = process.env[ENV_EVM_KEY]?.trim() ?? "";
  if (raw.length === 0) {
    throw new SandboxRefusal(
      "missing_env",
      `${ENV_EVM_KEY} is empty — live EVM needs the operator key (name in .env.example)`,
    );
  }
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!isHex(hex, { strict: true }) || hex.length !== 66) {
    throw new SandboxRefusal(
      "bad_env",
      `${ENV_EVM_KEY} is not a 32-byte hex private key`,
    );
  }
  return privateKeyToAccount(hex as Hex);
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
    freeMaxItemBytes: SIM_FREE_MAX_ITEM_BYTES,
    initialFreeBytes: 0,
    serviceConfirmations: 1,
  });
  const submitAnswers: SubmitAnswer[] = [];
  const sentTxIds: string[] = [];
  const fetchImpl = recordSubmitAnswers(createSimulatedTurboFetch(w), submitAnswers);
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
      assert.equal(w.freeRemaining.size, 0, "the free tier must not cover the job");
      assert.ok(w.charged.size >= 2, "bundle and metadata are both charged");
      for (const [id, n] of w.charged) {
        assert.equal(n, 1, `item ${id} charged once`);
      }
      assert.equal(w.balances.size, 1, "sim credit exists for the payer only");
    },
  } as const;

  if (stack.vm === "evm") {
    const local = privateKeyToAccount(generatePrivateKey());
    setSimulatedPayer(w, storagePayerAddress({
      status: "connected",
      vm: "evm",
      address: local.address,
      namespace: stack.namespace,
      chainId: stack.chainId,
    }));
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
  setSimulatedPayer(w, address);
  const base = createSvmStorageDepositPorts({ stack, wallet });
  assert.ok(base != null, "local wallet must bind the sign-and-send port");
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
      createSigner: async () => createSvmDataItemSigner({ wallet, address }),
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
  const fetchImpl = recordSubmitAnswers(liveTurboFetch, submitAnswers);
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
    const local = readEvmKeyFromEnv();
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
  const svm = createSvmStorageDepositPorts({ stack, wallet });
  assert.ok(svm != null, "local wallet must bind the sign-and-send port");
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
      createSigner: async () => createSvmDataItemSigner({ wallet, address }),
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

type ImageLoader = typeof defaultImageLoader;

/**
 * Next ships the loader as CommonJS `exports.default`; under Node ESM the
 * default import is the whole `module.exports`.
 */
function unwrapDefault(mod: ImageLoader | { default: ImageLoader }): ImageLoader {
  return typeof mod === "function" ? mod : mod.default;
}

const nextImageLoader = unwrapDefault(defaultImageLoader);

const IMAGE_CONFIG = {
  ...imageConfigDefault,
  ...nextConfig.images,
  path: "/_next/image",
} as const;

/** The URL `next/image` requests for `src` — Next's own default loader. */
function nextImageUrlFor(src: string): string {
  return nextImageLoader({
    config: IMAGE_CONFIG,
    src,
    width: IMAGE_WIDTH,
    quality: IMAGE_QUALITY,
  });
}

/**
 * Local `/_next/image` endpoint: the optimizer's request contract over the
 * world's gateway. Next itself runs no server here.
 */
function startNextImageEndpoint(
  readGateway: GatewayReader,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const sizes = [...IMAGE_CONFIG.deviceSizes, ...IMAGE_CONFIG.imageSizes];
  const qualities = IMAGE_CONFIG.qualities ?? [75];
  const server: Server = createServer((req, res) => {
    void (async () => {
      const reply = (status: number, type: string, body: string | Uint8Array) => {
        res.writeHead(status, { "content-type": type });
        res.end(body);
      };
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== IMAGE_CONFIG.path) {
        return reply(404, "text/plain", "not found");
      }
      const src = url.searchParams.get("url");
      const w = Number(url.searchParams.get("w"));
      const q = Number(url.searchParams.get("q"));
      if (src == null) return reply(400, "text/plain", '"url" parameter is required');
      let remote: URL;
      try {
        remote = new URL(src);
      } catch {
        return reply(400, "text/plain", '"url" parameter is invalid');
      }
      if (!hasRemoteMatch(IMAGE_CONFIG.domains, IMAGE_CONFIG.remotePatterns, remote)) {
        return reply(400, "text/plain", '"url" parameter is not allowed');
      }
      if (!sizes.includes(w)) return reply(400, "text/plain", '"w" is not allowed');
      if (!qualities.includes(q)) return reply(400, "text/plain", '"q" is not allowed');
      const upstream = await readGateway(remote.href);
      if (upstream.status !== 200) {
        return reply(upstream.status, "text/plain", "upstream is not 200");
      }
      if (upstream.contentType == null || !upstream.contentType.startsWith("image/")) {
        return reply(400, "text/plain", "upstream is not an image");
      }
      return reply(200, upstream.contentType, upstream.bytes);
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr != null && typeof addr === "object");
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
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

  const photos: StorageUploadItem[] = [
    { data: TINY_PNG, contentType: "image/png" },
    { data: paddedPng(PADDED_PHOTO_BYTES), contentType: "image/png" },
  ];

  // 3. upload job — signs, quotes, deposits through the owner, posts.
  const baseCreateSigner = harness.jobPorts.createSigner;
  const result = await runStorageUploadJob({
    session,
    photos,
    buildItems: (photoUris) => [
      storageItemFromJson(
        { app: "kargain", kind: "sandbox-e2e", namespace, photos: photoUris },
        kargainStorageTags({ type: "sandbox-e2e", version: "1" }),
      ),
    ],
    onProgress: (p) =>
      log(namespace, p.kind === "photos" ? `post photos ${p.current}/${p.total}` : "post metadata"),
    onDepositNotice: (n) => log(namespace, `deposit notice: ${n.cause}`),
    ports: {
      ...harness.jobPorts,
      createSigner: async () => {
        const made = baseCreateSigner != null ? await baseCreateSigner() : null;
        assert.ok(made != null, "world must provide the signer for this account");
        assert.ok(made.ok, `signer refused: ${made.ok ? "" : made.cause}`);
        log(namespace, `signer type=${made.signer.signatureType}`);
        return made;
      },
    },
  });
  assert.equal(result.photoUris.length, photos.length);
  assert.equal(result.uris.length, 1);
  for (const uri of [...result.photoUris, ...result.uris]) {
    assert.match(uri, /^ar:\/\/[A-Za-z0-9_-]{43}$/, "ANS-104 id");
  }

  // 4. the deposit came from the owner: sent through its ports, credited by the service.
  assert.ok(
    harness.sentTxIds.length >= 1,
    "the deposit owner sent no deposit — the wallet already held credit above the job; use a fresh wallet",
  );
  const credited = harness.submitAnswers.filter(
    (a) => a.status === "creditedTransaction" && harness.sentTxIds.includes(a.txId),
  );
  assert.ok(
    credited.length >= 1,
    `no creditedTransaction for an owner-sent deposit (answers: ${JSON.stringify(harness.submitAnswers.map((a) => a.status))})`,
  );
  log(namespace, `deposit=${credited[0]!.txId} status=creditedTransaction`);
  harness.assertWorld();

  // 5. ids served by the row gateway.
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
  const metadata = JSON.parse(
    new TextDecoder().decode(served.get(result.uris[0]!)!.bytes),
  ) as { photos?: unknown };
  assert.deepEqual(metadata.photos, result.photoUris, "metadata names the inner photo ids");
  const unknown = await harness.readGateway(`${gatewayBase}/${"A".repeat(43)}`);
  assert.notEqual(unknown.status, 200, "an unknown id must not be served");

  // 6. next/image for an inner photo id.
  const photoUrl = urls.get(firstPhoto)!;
  assert.ok(
    process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test",
    "NODE_ENV must not be production/test — Next's loader skips host validation there",
  );
  assert.throws(
    () => nextImageUrlFor("https://unconfigured.example/photo.png"),
    /not configured under images/,
    "negative control: next/image refuses an unconfigured host",
  );
  const imagePath = nextImageUrlFor(photoUrl);
  const endpoint = await startNextImageEndpoint(harness.readGateway);
  try {
    const res = await fetch(`${endpoint.origin}${imagePath}`);
    const type = res.headers.get("content-type") ?? "";
    assert.equal(res.status, 200, `next/image ${imagePath}`);
    assert.match(type, /^image\//, "next/image content type");
    assertSameBytes(new Uint8Array(await res.arrayBuffer()), TINY_PNG, "next/image bytes");
    log(namespace, `next/image ${imagePath} status=${res.status} type=${type}`);
    const denied = await fetch(
      `${endpoint.origin}${imagePath.replace(
        encodeURIComponent(photoUrl),
        encodeURIComponent("https://unconfigured.example/photo.png"),
      )}`,
    );
    assert.equal(denied.status, 400, "negative control: endpoint refuses an unconfigured host");
  } finally {
    await endpoint.close();
  }
  return "passed";
}

// ---------------------------------------------------------------- cli

function parseArgs(argv: readonly string[]): {
  mode: "sim" | "live";
  namespaces: number[];
} {
  let sim = false;
  let live = false;
  const namespaces: number[] = [];
  for (const arg of argv) {
    if (arg === "--sim") sim = true;
    else if (arg === "--live") live = true;
    else if (arg === "--") continue;
    else if (/^\d+$/.test(arg)) namespaces.push(Number(arg));
    else throw new Error(`unknown argument ${arg} (use --sim | --live | <namespace>…)`);
  }
  if (sim && live) throw new Error("--sim and --live are exclusive");
  return {
    mode: live ? "live" : "sim",
    namespaces: namespaces.length > 0 ? namespaces : [...DEFAULT_NAMESPACES],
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
  const { mode, namespaces } = parseArgs(process.argv.slice(2));
  log(null, `e2e:storage-sandbox mode=${mode} namespaces=${namespaces.join(",")}`);

  const outcomes: Array<{ namespace: number; outcome: string }> = [];
  let failed = false;
  for (const namespace of namespaces) {
    try {
      outcomes.push({ namespace, outcome: await runNamespace(mode, namespace) });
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
