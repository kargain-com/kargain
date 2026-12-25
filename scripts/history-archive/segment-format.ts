/**
 * Sole owner of the history archive segment format (ADR 0023 §b) and its one
 * loader. The server, restore, and the build command read segments only
 * through `loadSegment`.
 *
 * Runs under plain `node` (type stripping): erasable TypeScript only, Node
 * built-ins only, explicit `.ts` specifiers, `import type` for types.
 */
import { createHash } from "node:crypto";

import type { HistoryArchiveSegmentRecord } from "../../lib/history-archive/manifest.ts";

export const HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION = 1;

/** Raw node JSON of one `eth_getLogs` entry. */
export type RpcLog = Record<string, unknown> & {
  address: string;
  topics: string[];
  blockNumber: string;
  blockHash: string;
  logIndex: string;
};

/** Raw node JSON of one `eth_getBlockByNumber(n, true)` answer. */
export type RpcBlock = Record<string, unknown> & {
  number: string;
  hash: string;
  transactions: Record<string, unknown>[];
};

/**
 * Segment contents: every log of the address set in the range, every full
 * block that holds one of them, and the first and boundary blocks of the range.
 */
export type SegmentContents = {
  formatVersion: number;
  chainId: number;
  fromBlock: number;
  toBlock: number;
  addresses: string[];
  logs: RpcLog[];
  blocks: RpcBlock[];
};

export type LoadedLog = {
  raw: RpcLog;
  address: string;
  topics: string[];
  blockNumber: number;
  logIndex: number;
};

export type LoadedSegment = {
  record: HistoryArchiveSegmentRecord;
  logs: LoadedLog[];
  blocks: Map<number, RpcBlock>;
};

export class SegmentRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string, detail: string) {
    super(`history archive segment refused (${reason}): ${detail}`);
    this.name = "SegmentRefusedError";
    this.reason = reason;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const HEX_QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;
const HEX_ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX_HASH = /^0x[0-9a-f]{64}$/;

/** Parse a JSON-RPC hex quantity; `null` when it is not one. */
export function parseQuantity(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const lower = value.toLowerCase();
  if (!HEX_QUANTITY.test(lower)) return null;
  const n = Number.parseInt(lower.slice(2), 16);
  return Number.isSafeInteger(n) ? n : null;
}

export function toQuantity(n: number): string {
  return `0x${n.toString(16)}`;
}

function sortedAddresses(addresses: readonly string[]): string[] {
  return [...new Set(addresses.map((a) => a.toLowerCase()))].sort();
}

function logOrder(a: RpcLog, b: RpcLog): number {
  return (
    (parseQuantity(a.blockNumber) ?? 0) - (parseQuantity(b.blockNumber) ?? 0) ||
    (parseQuantity(a.logIndex) ?? 0) - (parseQuantity(b.logIndex) ?? 0)
  );
}

/** Canonical bytes of a segment: sorted addresses, logs, and blocks. */
export function encodeSegment(contents: SegmentContents): Buffer {
  const canonical: SegmentContents = {
    formatVersion: contents.formatVersion,
    chainId: contents.chainId,
    fromBlock: contents.fromBlock,
    toBlock: contents.toBlock,
    addresses: sortedAddresses(contents.addresses),
    logs: [...contents.logs].sort(logOrder),
    blocks: [...contents.blocks].sort(
      (a, b) => (parseQuantity(a.number) ?? 0) - (parseQuantity(b.number) ?? 0),
    ),
  };
  return Buffer.from(`${JSON.stringify(canonical)}\n`, "utf8");
}

/** Manifest record of encoded segment bytes, before its asset is named. */
export function segmentRecordFor(
  bytes: Uint8Array,
  contents: SegmentContents,
): Omit<HistoryArchiveSegmentRecord, "asset"> {
  return {
    chainId: contents.chainId,
    fromBlock: contents.fromBlock,
    toBlock: contents.toBlock,
    addresses: sortedAddresses(contents.addresses),
    formatVersion: contents.formatVersion,
    byteSize: bytes.length,
    sha256: sha256Hex(bytes),
  };
}

function refuse(reason: string, detail: string): never {
  throw new SegmentRefusedError(reason, detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameAddressSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

/**
 * The one loader. Checks byte size, SHA-256, format version, chain, and that
 * the contents agree with the manifest record: every log is inside the range
 * and the address set; every log's block is present with the same hash; the
 * first and boundary blocks are present; every other block holds a log.
 * Throws {@link SegmentRefusedError}.
 */
export function loadSegment(
  bytes: Uint8Array,
  record: HistoryArchiveSegmentRecord,
): LoadedSegment {
  if (bytes.length !== record.byteSize) {
    refuse("size", `${bytes.length} bytes, manifest records ${record.byteSize}`);
  }
  const digest = sha256Hex(bytes);
  if (digest !== record.sha256) {
    refuse("digest", `sha256 ${digest}, manifest records ${record.sha256}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    refuse("json", "segment is not JSON");
  }
  if (!isRecord(parsed)) refuse("json", "segment is not a JSON object");
  if (
    parsed.formatVersion !== HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION ||
    record.formatVersion !== HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION
  ) {
    refuse(
      "format_version",
      `segment ${String(parsed.formatVersion)}, manifest ${record.formatVersion}, supported ${HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION}`,
    );
  }
  if (parsed.chainId !== record.chainId) {
    refuse("chain", `segment chain ${String(parsed.chainId)}, manifest ${record.chainId}`);
  }
  if (parsed.fromBlock !== record.fromBlock || parsed.toBlock !== record.toBlock) {
    refuse(
      "range",
      `segment ${String(parsed.fromBlock)}–${String(parsed.toBlock)}, manifest ${record.fromBlock}–${record.toBlock}`,
    );
  }
  const addresses = parsed.addresses;
  if (
    !Array.isArray(addresses) ||
    !addresses.every((a) => typeof a === "string" && HEX_ADDRESS.test(a)) ||
    !sameAddressSet(addresses as string[], record.addresses)
  ) {
    refuse("addresses", "segment address set differs from the manifest record");
  }
  const addressSet = new Set(record.addresses);
  if (!Array.isArray(parsed.blocks) || !Array.isArray(parsed.logs)) {
    refuse("json", "segment lacks logs or blocks");
  }

  const blocks = new Map<number, RpcBlock>();
  for (const block of parsed.blocks as unknown[]) {
    if (!isRecord(block)) refuse("block", "block is not an object");
    const n = parseQuantity(block.number);
    if (n === null || typeof block.hash !== "string" || !HEX_HASH.test(block.hash)) {
      refuse("block", "block lacks a number or hash");
    }
    if (n < record.fromBlock || n > record.toBlock) {
      refuse("block", `block ${n} is outside ${record.fromBlock}–${record.toBlock}`);
    }
    if (!Array.isArray(block.transactions) || !block.transactions.every(isRecord)) {
      refuse("block", `block ${n} is not a full block`);
    }
    if (blocks.has(n)) refuse("block", `block ${n} appears twice`);
    blocks.set(n, block as RpcBlock);
  }

  const logs: LoadedLog[] = [];
  const blocksWithLogs = new Set<number>();
  for (const log of parsed.logs as unknown[]) {
    if (!isRecord(log)) refuse("log", "log is not an object");
    const blockNumber = parseQuantity(log.blockNumber);
    const logIndex = parseQuantity(log.logIndex);
    const address = typeof log.address === "string" ? log.address.toLowerCase() : "";
    const topics = log.topics;
    if (
      blockNumber === null ||
      logIndex === null ||
      !Array.isArray(topics) ||
      !topics.every((t) => typeof t === "string") ||
      typeof log.blockHash !== "string"
    ) {
      refuse("log", "log lacks block number, log index, topics or block hash");
    }
    if (log.removed === true) refuse("log", `log ${blockNumber}/${logIndex} is removed`);
    if (blockNumber < record.fromBlock || blockNumber > record.toBlock) {
      refuse("log", `log in block ${blockNumber} is outside ${record.fromBlock}–${record.toBlock}`);
    }
    if (!addressSet.has(address)) {
      refuse("log", `log address ${address} is outside the segment address set`);
    }
    const block = blocks.get(blockNumber);
    if (!block) refuse("log", `block ${blockNumber} of a log is missing`);
    if (block.hash.toLowerCase() !== log.blockHash.toLowerCase()) {
      refuse("log", `block ${blockNumber} hash differs from its log's block hash`);
    }
    blocksWithLogs.add(blockNumber);
    logs.push({
      raw: log as RpcLog,
      address,
      topics: (topics as string[]).map((t) => t.toLowerCase()),
      blockNumber,
      logIndex,
    });
  }

  for (const required of [record.fromBlock, record.toBlock]) {
    if (!blocks.has(required)) refuse("block", `required block ${required} is missing`);
  }
  for (const n of blocks.keys()) {
    if (n !== record.fromBlock && n !== record.toBlock && !blocksWithLogs.has(n)) {
      refuse("block", `block ${n} holds no log of the segment`);
    }
  }

  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  return { record, logs, blocks };
}
