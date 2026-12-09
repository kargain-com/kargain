/**
 * Shared projection types/helpers (S7c-2 / S7c-4).
 */

import type { StructuredPayloadDraft } from "./parse-transaction-ingest.js";

export type RawPayloadForProjection = Pick<
  StructuredPayloadDraft,
  | "id"
  | "namespace"
  | "slot"
  | "txIndexInBlock"
  | "logIndex"
  | "contractName"
  | "eventName"
  | "payloadBytes"
>;

/** Slot-ordered monotonic bigint used as provenance timestamp (D-05 clocks incomparable cross-VM). */
export function provenanceTimestampFromSlot(slot: number): bigint {
  return BigInt(slot);
}

export function sortRawPayloadsOrdered(
  rows: readonly RawPayloadForProjection[],
): RawPayloadForProjection[] {
  return [...rows].sort((a, b) => {
    if (a.namespace !== b.namespace) return a.namespace - b.namespace;
    if (a.slot !== b.slot) return a.slot - b.slot;
    if (a.txIndexInBlock !== b.txIndexInBlock) {
      return a.txIndexInBlock - b.txIndexInBlock;
    }
    return a.logIndex - b.logIndex;
  });
}

/** Compare structured_payload ids (`namespace:slot:tx:log`) in raw order. */
export function compareRawPayloadIds(a: string, b: string): number {
  const pa = a.split(":").map((p) => Number(p));
  const pb = b.split(":").map((p) => Number(p));
  if (pa.length !== 4 || pb.length !== 4) {
    throw new Error(`invalid raw payload id for order compare: ${a} / ${b}`);
  }
  for (let i = 0; i < 4; i++) {
    const av = pa[i]!;
    const bv = pb[i]!;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}
