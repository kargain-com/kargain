/**
 * Simulated EVM / SVM chain for the storage automaton port test.
 *
 * One block per `mine()`. EVM: per-payer nonces, mempool replacement by
 * priority, wallet-held transactions the RPC pending view cannot see, a
 * reorg hook. SVM: a transaction lives while `height <= lastValid`.
 * Nothing here knows the storage owners — they reach it only through ports.
 */

import { getBase58Decoder } from "@solana/kit";

export type ChainTx = {
  id: string;
  from: string;
  to: string;
  value: bigint;
  /** EVM account nonce; -1 on SVM. */
  nonce: number;
  /** SVM lifetime. */
  blockhash: string | null;
  lastValid: number | null;
  status: "held" | "mempool" | "mined" | "dropped";
  minedAt: number | null;
  /** Higher wins a nonce replacement. */
  priority: number;
  /** Height at which a wallet-held transaction is broadcast. */
  releaseAt: number | null;
};

/** Blocks after which a block counts as finalized: `height - FINAL_DEPTH + 1`. */
export const EVM_FINAL_DEPTH = 4;
export const SVM_FINAL_DEPTH = 3;
export const SVM_LIFETIME_BLOCKS = 8;

export class SimChain {
  readonly vm: "evm" | "svm";
  height = 100;
  txs: ChainTx[] = [];
  private seq = 0;
  private readonly minedNonces = new Map<string, number>();
  readonly reorgs: Array<{ repl: ChainTx; orig: ChainTx; done: boolean }> = [];

  constructor(vm: "evm" | "svm") {
    this.vm = vm;
  }

  private nextId(): string {
    this.seq += 1;
    if (this.vm === "evm") return `0x${this.seq.toString(16).padStart(64, "0")}`;
    const bytes = new Uint8Array(64).fill(0x5a);
    new DataView(bytes.buffer).setUint32(0, this.seq, true);
    return getBase58Decoder().decode(bytes);
  }

  blockhashAt(height: number): string {
    const bytes = new Uint8Array(32).fill(0x33);
    new DataView(bytes.buffer).setUint32(0, height, true);
    return getBase58Decoder().decode(bytes);
  }

  get(id: string): ChainTx | undefined {
    return this.txs.find((t) => t.id === id);
  }

  private minedNonce(from: string): number {
    return this.minedNonces.get(from.toLowerCase()) ?? 0;
  }

  /** The wallet's own next nonce — sees what it still holds. */
  walletNonce(from: string): number {
    let n = this.minedNonce(from);
    while (
      this.txs.some(
        (t) =>
          (t.status === "mempool" || t.status === "held") &&
          t.from.toLowerCase() === from.toLowerCase() &&
          t.nonce === n,
      )
    ) {
      n += 1;
    }
    return n;
  }

  /** What `eth_getTransactionCount(pending)` answers: only the node's mempool. */
  rpcPendingNonce(from: string): number {
    let n = this.minedNonce(from);
    while (
      this.txs.some(
        (t) =>
          t.status === "mempool" &&
          t.from.toLowerCase() === from.toLowerCase() &&
          t.nonce === n,
      )
    ) {
      n += 1;
    }
    return n;
  }

  countAt(from: string, block: number): number {
    return this.txs.filter(
      (t) =>
        t.status === "mined" &&
        t.minedAt != null &&
        t.minedAt <= block &&
        t.from.toLowerCase() === from.toLowerCase(),
    ).length;
  }

  broadcastEvm(args: {
    from: string;
    to: string;
    value: bigint;
    nonce?: number;
    priority?: number;
    heldUntil?: number;
  }): ChainTx {
    const tx: ChainTx = {
      id: this.nextId(),
      from: args.from,
      to: args.to,
      value: args.value,
      nonce: args.nonce ?? this.walletNonce(args.from),
      blockhash: null,
      lastValid: null,
      status: args.heldUntil != null ? "held" : "mempool",
      minedAt: null,
      priority: args.priority ?? 0,
      releaseAt: args.heldUntil ?? null,
    };
    this.txs.push(tx);
    return tx;
  }

  broadcastSvm(args: {
    from: string;
    to: string;
    value: bigint;
    blockhash: string;
    lastValid: number;
    /** The wallet signed it and holds it; it broadcasts at this height. */
    heldUntil?: number;
  }): ChainTx {
    const tx: ChainTx = {
      id: this.nextId(),
      from: args.from,
      to: args.to,
      value: args.value,
      nonce: -1,
      blockhash: args.blockhash,
      lastValid: args.lastValid,
      status: args.heldUntil != null ? "held" : "mempool",
      minedAt: null,
      priority: 0,
      releaseAt: args.heldUntil ?? null,
    };
    this.txs.push(tx);
    return tx;
  }

  confirmations(tx: ChainTx): number {
    return tx.status === "mined" && tx.minedAt != null
      ? this.height - tx.minedAt + 1
      : 0;
  }

  finalizedHeight(): number {
    return this.height - (this.vm === "evm" ? EVM_FINAL_DEPTH : SVM_FINAL_DEPTH) + 1;
  }

  mine(): void {
    this.height += 1;
    for (const t of this.txs) {
      if (t.status === "held" && t.releaseAt != null && t.releaseAt <= this.height) {
        t.status = "mempool";
      }
    }
    if (this.vm === "evm") {
      const froms = new Set(
        this.txs.filter((t) => t.status === "mempool").map((t) => t.from.toLowerCase()),
      );
      for (const from of froms) {
        for (;;) {
          const next = this.minedNonce(from);
          const cands = this.txs.filter(
            (t) =>
              t.status === "mempool" &&
              t.from.toLowerCase() === from &&
              t.nonce === next,
          );
          if (cands.length === 0) break;
          const win = cands.reduce((a, b) => (b.priority >= a.priority ? b : a));
          win.status = "mined";
          win.minedAt = this.height;
          for (const c of cands) if (c !== win) c.status = "dropped";
          this.minedNonces.set(from, next + 1);
        }
      }
    } else {
      for (const t of this.txs) {
        if (t.status !== "mempool") continue;
        if (t.lastValid != null && this.height <= t.lastValid) {
          t.status = "mined";
          t.minedAt = this.height;
        } else {
          t.status = "dropped";
        }
      }
    }
    for (const r of this.reorgs) {
      if (
        !r.done &&
        r.repl.status === "mined" &&
        r.repl.minedAt != null &&
        this.height - r.repl.minedAt >= 1
      ) {
        r.done = true;
        r.repl.status = "dropped";
        r.orig.status = "mined";
        r.orig.minedAt = r.repl.minedAt;
      }
    }
  }
}
