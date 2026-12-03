/**
 * Reusable simulated Turbo payment + upload + gateway (Acceptance; #103 reuses).
 * Implements the eight Turbo endpoints and a simple gateway for ar:// ids.
 */

import type { StoragePaymentToken } from "@/lib/storage/storage-service-rows";
import type { TurboFetch } from "@/lib/storage/turbo-http";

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

export type SimulatedTurboWorld = {
  config: SimulatedTurboConfig;
  balances: Map<string, bigint>;
  freeRemaining: Map<string, number>;
  stored: Map<string, Uint8Array>;
  charged: Map<string, number>;
  txs: Map<string, SimulatedChainTx>;
  pendingSeen: Set<string>;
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
    freeMaxItemBytes: 100,
    initialFreeBytes: 0,
    serviceConfirmations: 1,
    ...config,
  };
  return {
    config: full,
    balances: new Map(),
    freeRemaining: new Map(),
    stored: new Map(),
    charged: new Map(),
    txs: new Map(),
    pendingSeen: new Set(),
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

function parsePath(url: string): { hostPath: string; path: string } {
  const u = new URL(url);
  return { hostPath: `${u.origin}${u.pathname}`, path: u.pathname + u.search };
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
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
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
        if (tx.status === "failed" || tx.to !== (w.config.addresses[token] ?? "")) {
          return jsonResponse(200, { status: "failedTransaction" });
        }
        if (tx.confirmations < w.config.serviceConfirmations) {
          w.pendingSeen.add(tx.hash);
          return jsonResponse(200, { status: "pendingTransaction" });
        }
        creditSimulatedDeposit(w, token, tx.from, tx.value);
        return jsonResponse(200, { status: "creditedTransaction" });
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
        return jsonResponse(200, { bytes: String(left) });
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

    // GET /info
    if (method === "GET" && (path === "/v1/info" || path.endsWith("/info"))) {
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
        // id = first 32 hex of bytes hash-ish: use length+first bytes as stub id from ANS-104 — tests pass id via content
        // For sim, derive id from a simple hash of bytes
        const id = simpleId(bytes);
        if (w.stored.has(id)) {
          if (!w.config.dupCharges) {
            return jsonResponse(202, "");
          }
        }
        // Free tier / balance: use a synthetic payer address "user" unless set on world
        const payer = (w as { lastPayer?: string }).lastPayer ?? "user";
        const freeLeft =
          w.freeRemaining.get(payer.toLowerCase()) ?? w.config.initialFreeBytes;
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
          w.freeRemaining.set(payer.toLowerCase(), freeLeft - bytes.byteLength);
        }
        w.stored.set(id, bytes);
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
      const bytes = w.stored.get(id);
      if (bytes == null) return jsonResponse(404, "not found");
      return {
        status: 200,
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () =>
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ),
      };
    }

    return jsonResponse(404, { error: "unknown_route", path });
  };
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
