/**
 * Reusable simulated Turbo payment + upload + gateway (Acceptance; #103 reuses).
 * Implements the eight Turbo endpoints and a simple gateway for ar:// ids.
 */

import { DataItem } from "@dha-team/arbundles/web";

import type { StoragePaymentToken } from "@/lib/storage/storage-service-rows";
import type { TurboFetch } from "@/lib/storage/turbo-http";
import {
  turboFixtureUploadInfo,
  turboSubmitBody,
} from "../fixtures/turbo/index";

export type SimulatedTurboConfig = {
  paymentBase: string;
  uploadBase: string;
  gatewayBase: string;
  addresses: Partial<Record<StoragePaymentToken, string>>;
  /** winc credited per native base unit deposited (net rate). */
  netWincPerBase: bigint;
  /** Price: fixed per item + per byte. */
  perItemWinc: bigint;
  perByteWinc: bigint;
  freeMaxItemBytes: number;
  initialFreeBytes: number;
  /** Confirmations the payment service needs before credited. */
  serviceConfirmations: number;
  /** When true, duplicate POST charges again. */
  dupCharges?: boolean;
};

export type SimulatedChainTx = {
  hash: string;
  from: string;
  to: string;
  value: bigint;
  confirmations: number;
  status: "pending" | "success" | "failed";
};

/** What the gateway serves for an ANS-104 id: the payload and its `Content-Type` tag. */
export type SimulatedServedItem = {
  data: Uint8Array;
  contentType: string | null;
};

export type SimulatedTurboWorld = {
  config: SimulatedTurboConfig;
  balances: Map<string, bigint>;
  freeRemaining: Map<string, number>;
  stored: Map<string, Uint8Array>;
  /** ANS-104 ids → served payload. */
  served: Map<string, SimulatedServedItem>;
  charged: Map<string, number>;
  txs: Map<string, SimulatedChainTx>;
  pendingSeen: Set<string>;
  /** Tx ids already credited — the service credits a deposit once, however often it is reported. */
  credited: Set<string>;
  submitFailuresLeft: number;
  uploadFailures: Array<"before" | "after" | null>;
};

function balanceKey(token: StoragePaymentToken, address: string): string {
  return `${token}|${address.toLowerCase()}`;
}

export function createSimulatedTurboWorld(
  config: Partial<SimulatedTurboConfig> &
    Pick<SimulatedTurboConfig, "addresses">,
): SimulatedTurboWorld {
  const full: SimulatedTurboConfig = {
    paymentBase: "https://payment.sim.test/v1",
    uploadBase: "https://upload.sim.test/v1",
    gatewayBase: "https://gateway.sim.test",
    netWincPerBase: 13n,
    perItemWinc: 50n,
    perByteWinc: 1n,
    // Same ceiling as the captured sandbox upload `/info`.
    freeMaxItemBytes: turboFixtureUploadInfo.freeUploadLimitBytes,
    initialFreeBytes: 0,
    serviceConfirmations: 1,
    ...config,
  };
  return {
    config: full,
    balances: new Map(),
    freeRemaining: new Map(),
    stored: new Map(),
    served: new Map(),
    charged: new Map(),
    txs: new Map(),
    pendingSeen: new Set(),
    credited: new Set(),
    submitFailuresLeft: 0,
    uploadFailures: [],
  };
}

export function simulatedItemPrice(
  w: SimulatedTurboWorld,
  bytes: number,
): bigint {
  return w.config.perItemWinc + w.config.perByteWinc * BigInt(bytes);
}

export function creditSimulatedDeposit(
  w: SimulatedTurboWorld,
  token: StoragePaymentToken,
  address: string,
  baseUnits: bigint,
): void {
  const key = balanceKey(token, address);
  w.balances.set(key, (w.balances.get(key) ?? 0n) + baseUnits * w.config.netWincPerBase);
}

/** Credit a reported deposit once; reporting it again changes nothing. */
export function creditSimulatedDepositOnce(
  w: SimulatedTurboWorld,
  token: StoragePaymentToken,
  tx: SimulatedChainTx,
): void {
  if (w.credited.has(tx.hash)) return;
  w.credited.add(tx.hash);
  creditSimulatedDeposit(w, token, tx.from, tx.value);
}

function parsePath(url: string): { hostPath: string; path: string } {
  const u = new URL(url);
  return { hostPath: `${u.origin}${u.pathname}`, path: u.pathname + u.search };
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function jsonResponse(status: number, body: unknown): {
  status: number;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
} {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    text: async () => text,
    arrayBuffer: async () => asArrayBuffer(new TextEncoder().encode(text)),
  };
}

/**
 * TurboFetch that answers against the simulated world.
 */
export function createSimulatedTurboFetch(w: SimulatedTurboWorld): TurboFetch {
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = String(input);
    const { path } = parsePath(url);

    // GET /account/balance/{token}?address=
    {
      const m = path.match(
        /^\/v1\/account\/balance\/([^/?]+)\?address=([^&]+)/,
      );
      if (method === "GET" && m) {
        const token = decodeURIComponent(m[1]!) as StoragePaymentToken;
        const address = decodeURIComponent(m[2]!);
        const bal = w.balances.get(balanceKey(token, address)) ?? 0n;
        if (bal === 0n) return jsonResponse(404, { error: "not_found" });
        return jsonResponse(200, { winc: bal.toString() });
      }
    }

    // POST /account/balance/{token}
    {
      const m = path.match(/^\/v1\/account\/balance\/([^/?]+)$/);
      if (method === "POST" && m) {
        if (w.submitFailuresLeft > 0) {
          w.submitFailuresLeft -= 1;
          return jsonResponse(503, { error: "unavailable" });
        }
        const token = decodeURIComponent(m[1]!) as StoragePaymentToken;
        const bodyText =
          typeof init?.body === "string"
            ? init.body
            : init?.body != null
              ? new TextDecoder().decode(init.body)
              : "{}";
        let txId = "";
        try {
          txId = String((JSON.parse(bodyText) as { tx_id?: string }).tx_id ?? "");
        } catch {
          return jsonResponse(400, { error: "bad_body" });
        }
        const tx = w.txs.get(txId);
        if (tx == null || tx.status === "pending") {
          return jsonResponse(404, { error: "not_found" });
        }
        const pin = w.config.addresses[token] ?? "";
        // Acknowledgement `destinationAddress` is the payer (credit owner),
        // matching recorded sandbox bodies — not the on-chain deposit pin.
        const creditAddress = tx.from;
        if (tx.status === "failed" || tx.to !== pin) {
          return jsonResponse(
            200,
            turboSubmitBody("failedTransaction", {
              transactionId: txId,
              destinationAddress:
                tx.to.length > 0 ? tx.to : pin,
              tokenType: token,
            }),
          );
        }
        if (tx.confirmations < w.config.serviceConfirmations) {
          w.pendingSeen.add(tx.hash);
          return jsonResponse(
            200,
            turboSubmitBody("pendingTransaction", {
              transactionId: txId,
              destinationAddress: creditAddress,
              tokenType: token,
            }),
          );
        }
        creditSimulatedDepositOnce(w, token, tx);
        return jsonResponse(
          200,
          turboSubmitBody("creditedTransaction", {
            transactionId: txId,
            destinationAddress: creditAddress,
            tokenType: token,
            winstonCreditAmount: String(tx.value),
            message: "Transaction credited",
          }),
        );
      }
    }

    // GET /account/free?address=
    {
      const m = path.match(/^\/v1\/account\/free\?address=([^&]+)/);
      if (method === "GET" && m) {
        const address = decodeURIComponent(m[1]!);
        const left =
          w.freeRemaining.get(address.toLowerCase()) ??
          w.config.initialFreeBytes;
        return jsonResponse(200, { bytesRemaining: Number(left) });
      }
    }

    // GET /price/bytes/{n}
    {
      const m = path.match(/^\/v1\/price\/bytes\/(\d+)$/);
      if (method === "GET" && m) {
        const n = Number(m[1]);
        return jsonResponse(200, {
          winc: simulatedItemPrice(w, n).toString(),
        });
      }
    }

    // GET /price/{token}/{amount}
    {
      const m = path.match(/^\/v1\/price\/([^/]+)\/(\d+)$/);
      if (method === "GET" && m) {
        const amount = BigInt(m[2]!);
        return jsonResponse(200, {
          winc: (amount * w.config.netWincPerBase).toString(),
        });
      }
    }

    // GET /info — payment service: deposit addresses; upload service: free tier.
    if (method === "GET" && (path === "/v1/info" || path.endsWith("/info"))) {
      if (url.startsWith(w.config.uploadBase)) {
        return jsonResponse(200, {
          ...turboFixtureUploadInfo,
          freeUploadLimitBytes: w.config.freeMaxItemBytes,
          freeTier: {
            ...turboFixtureUploadInfo.freeTier,
            maxItemBytes: w.config.freeMaxItemBytes,
          },
          addresses: {
            ...turboFixtureUploadInfo.addresses,
            ...w.config.addresses,
          },
        });
      }
      return jsonResponse(200, { addresses: w.config.addresses });
    }

    // POST /tx/{token}
    {
      const m = path.match(/^\/v1\/tx\/([^/?]+)$/);
      if (method === "POST" && m) {
        const fail = w.uploadFailures.length > 0 ? w.uploadFailures.shift() : null;
        if (fail === "before") return jsonResponse(503, { error: "unavailable" });
        const token = decodeURIComponent(m[1]!) as StoragePaymentToken;
        const bytes =
          init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(0);
        // A verifiable ANS-104 item is stored under its own id (like the real
        // service). Any other bytes keep the stub id used by transport-level tests.
        const item = await parseSignedDataItem(bytes);
        const id = item?.id ?? simpleId(bytes);
        if (w.stored.has(id)) {
          if (!w.config.dupCharges) {
            return jsonResponse(202, "");
          }
        }
        // Free tier is per data-item owner. Fresh throwaway photo keys
        // (ANS-104 type 2, not the job's registered user owner) get a full
        // free lifetime (ADR 0017 Decision 3). The user owner and every other
        // signer use initialFreeBytes / seeded freeRemaining. Paid cost always
        // comes from the payer's winc.
        const payer = (w as { lastPayer?: string }).lastPayer ?? "user";
        const ownerB64 =
          item != null
            ? Buffer.from(item.owner).toString("base64url")
            : null;
        const userOwnerB64 = (w as { userOwnerB64?: string }).userOwnerB64;
        const isThrowawayPhoto =
          item != null &&
          item.signatureType === 2 &&
          (userOwnerB64 == null || ownerB64 !== userOwnerB64);
        // Throwaways: per-owner lifetime. Everyone else: the payer's free bytes
        // (same identity as GET /account/free and paidWincForSignedItems).
        const freeOwner = isThrowawayPhoto
          ? `throwaway:${ownerB64}`
          : payer.toLowerCase();
        const defaultFree = isThrowawayPhoto
          ? turboFixtureUploadInfo.freeTier.lifetimeBytes
          : w.config.initialFreeBytes;
        const freeLeft = w.freeRemaining.get(freeOwner) ?? defaultFree;
        const free =
          bytes.byteLength <= w.config.freeMaxItemBytes &&
          freeLeft >= bytes.byteLength;
        const cost = free ? 0n : simulatedItemPrice(w, bytes.byteLength);
        const bal = w.balances.get(balanceKey(token, payer)) ?? 0n;
        if (bal < cost) {
          return jsonResponse(402, { error: "payment_required" });
        }
        if (cost > 0n) {
          w.balances.set(balanceKey(token, payer), bal - cost);
        }
        if (free) {
          w.freeRemaining.set(freeOwner, freeLeft - bytes.byteLength);
        }
        w.stored.set(id, bytes);
        if (item != null) {
          w.served.set(id, { data: item.data, contentType: item.contentType });
        }
        w.charged.set(id, (w.charged.get(id) ?? 0) + 1);
        if (fail === "after") return jsonResponse(503, { error: "unavailable" });
        return jsonResponse(200, { id });
      }
    }

    // GET /tx/{id}/status
    {
      const m = path.match(/^\/v1\/tx\/([^/]+)\/status$/);
      if (method === "GET" && m) {
        const id = decodeURIComponent(m[1]!);
        if (!w.stored.has(id)) return jsonResponse(404, { error: "not_found" });
        return jsonResponse(200, { status: "FINALIZED" });
      }
    }

    // Gateway GET /{id}
    if (method === "GET" && url.startsWith(w.config.gatewayBase)) {
      const id = url.slice(w.config.gatewayBase.length).replace(/^\//, "");
      const bytes = w.served.get(id)?.data ?? w.stored.get(id);
      if (bytes == null) return jsonResponse(404, "not found");
      return {
        status: 200,
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () => asArrayBuffer(bytes),
      };
    }

    return jsonResponse(404, { error: "unknown_route", path });
  };
}

type ParsedDataItem = {
  id: string;
  /** ANS-104 owner public key bytes (free-tier identity). */
  owner: Uint8Array;
  /** ANS-104 signature type (2 = throwaway ed25519 photo items). */
  signatureType: number;
  data: Uint8Array;
  contentType: string | null;
};

function contentTypeTag(tags: ReadonlyArray<{ name: string; value: string }>): string | null {
  return (
    tags.find((t) => t.name.toLowerCase() === "content-type")?.value ?? null
  );
}

/** Signature-verified ANS-104 item, or null. */
async function parseSignedDataItem(
  bytes: Uint8Array,
): Promise<ParsedDataItem | null> {
  try {
    const raw = Buffer.from(bytes);
    if (!(await DataItem.verify(raw))) return null;
    const item = new DataItem(raw);
    return {
      id: item.id,
      owner: new Uint8Array(item.rawOwner),
      signatureType: item.signatureType,
      data: item.rawData,
      contentType: contentTypeTag(item.tags),
    };
  } catch {
    return null;
  }
}

/**
 * Gateway read with headers — what a browser or `next/image` sees from
 * `GET {gatewayBase}/{id}` (the fetch port itself carries no headers).
 */
export function simulatedGatewayRead(
  w: SimulatedTurboWorld,
  url: string,
): { status: number; contentType: string | null; bytes: Uint8Array } {
  if (!url.startsWith(w.config.gatewayBase)) {
    return { status: 404, contentType: null, bytes: new Uint8Array(0) };
  }
  const id = url.slice(w.config.gatewayBase.length).replace(/^\//, "");
  const served = w.served.get(id);
  if (served != null) {
    return { status: 200, contentType: served.contentType, bytes: served.data };
  }
  const bytes = w.stored.get(id);
  if (bytes == null) {
    return { status: 404, contentType: null, bytes: new Uint8Array(0) };
  }
  return { status: 200, contentType: null, bytes };
}

function simpleId(bytes: Uint8Array): string {
  // Prefer ANS-104 id if present (bytes after signature); for tests use sha-256 of content via subtle sync fallback.
  let h = 2166136261;
  for (let i = 0; i < bytes.byteLength; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 16777619);
  }
  return `sim${(h >>> 0).toString(16).padStart(8, "0")}${bytes.byteLength.toString(16)}`;
}

export function setSimulatedPayer(w: SimulatedTurboWorld, payer: string): void {
  (w as { lastPayer?: string }).lastPayer = payer;
}
