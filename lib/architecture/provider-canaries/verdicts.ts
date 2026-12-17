/**
 * Pure verdicts: a function of recorded or live responses plus the values the
 * owners hold (pins, bounds, tolerances), passed in by the caller. No I/O and no
 * copy of any owner value lives here.
 */

import type { ProviderCanaryId, ProviderEntry } from "@/lib/architecture/providers";
import type { Finding } from "@/lib/architecture/provider-canaries/types";
import type { FetchProvenResult } from "@/lib/metadata-capture/run-pass";
import { turboAddressesEqual } from "@/lib/storage/turbo-http";
import type {
  TurboBytesPriceResult,
  TurboInfoResult,
  TurboTokenPriceResult,
  TurboUploadInfoResult,
} from "@/lib/storage/turbo-http";

function finding(
  canary: ProviderCanaryId,
  check: string,
  subject: string,
  expected: string,
  observed: string,
): Finding {
  return { canary, check, subject, expected, observed };
}

/** A canary that probed nothing proves nothing. */
export function verdictNonEmpty(
  canary: ProviderCanaryId,
  check: string,
  what: string,
  count: number,
): Finding[] {
  return count > 0
    ? []
    : [finding(canary, check, what, "at least one probe target", "none")];
}

// ------------------------------------------------------------------ turbo

export function verdictTurboDeposit(args: {
  service: string;
  token: string;
  pinned: string;
  info: TurboInfoResult;
}): Finding[] {
  const subject = `${args.service}/${args.token}`;
  const { info } = args;
  if (info.kind !== "info") {
    return [
      finding(
        "turbo-payment",
        "turbo-deposit",
        subject,
        "payment /info answers with deposit addresses",
        `/info ${info.kind}`,
      ),
    ];
  }
  const reported = (info.addresses as Record<string, string | undefined>)[
    args.token
  ];
  if (reported == null) {
    return [
      finding(
        "turbo-payment",
        "turbo-deposit",
        subject,
        `deposit address ${args.pinned}`,
        "token missing in /info",
      ),
    ];
  }
  if (!turboAddressesEqual(args.pinned, reported)) {
    return [
      finding(
        "turbo-payment",
        "turbo-deposit",
        subject,
        `deposit address ${args.pinned}`,
        `deposit address ${reported}`,
      ),
    ];
  }
  return [];
}

export function verdictTurboUploadLimit(args: {
  service: string;
  info: TurboUploadInfoResult;
  photoBoundBytes: number;
}): Finding[] {
  const { info } = args;
  if (info.kind !== "info") {
    return [
      finding(
        "turbo-upload",
        "turbo-upload",
        args.service,
        "upload /info answers with freeUploadLimitBytes",
        `/info ${info.kind}`,
      ),
    ];
  }
  if (info.freeUploadLimitBytes < args.photoBoundBytes) {
    return [
      finding(
        "turbo-upload",
        "turbo-upload",
        args.service,
        `freeUploadLimitBytes >= ${args.photoBoundBytes} (maximum signed photo item)`,
        `freeUploadLimitBytes = ${info.freeUploadLimitBytes}`,
      ),
    ];
  }
  return [];
}

export function verdictTurboPrice(args: {
  service: string;
  /** What was quoted, for example `bytes/102400` or `base-eth/1000000000000000`. */
  query: string;
  result: TurboBytesPriceResult | TurboTokenPriceResult;
}): Finding[] {
  const subject = `${args.service}/${args.query}`;
  const { result } = args;
  if (result.kind !== "price") {
    return [
      finding(
        "turbo-payment",
        "turbo-price",
        subject,
        "a positive winc price",
        `price ${result.kind}`,
      ),
    ];
  }
  if (result.winc <= 0n) {
    return [
      finding(
        "turbo-payment",
        "turbo-price",
        subject,
        "a positive winc price",
        `winc = ${result.winc}`,
      ),
    ];
  }
  return [];
}

// ---------------------------------------------------------------- gateways

export type GatewayAttempt = { id: string; result: FetchProvenResult };

/**
 * Green when the attempted document is fetched and proven against its id.
 */
export function verdictGateway(args: {
  gateway: string;
  attempts: readonly GatewayAttempt[];
}): Finding[] {
  if (args.attempts.length === 0) {
    return [
      finding(
        "gateway",
        "gateway-proof",
        args.gateway,
        "a document id to fetch and prove",
        "no document id attempted",
      ),
    ];
  }
  if (args.attempts.some((a) => a.result.doc != null)) return [];
  const observed = args.attempts
    .map((a) => {
      const r = a.result.reasons[0];
      return `${a.id}: header ${r?.header ?? "not_tried"}, raw ${r?.raw ?? "not_tried"}`;
    })
    .join("; ");
  return [
    finding(
      "gateway",
      "gateway-proof",
      args.gateway,
      "document fetched and proven against its id",
      observed,
    ),
  ];
}

// ---------------------------------------------------------- metadata status

export type MetadataStatusObservation =
  | {
      kind: "status";
      lastPassCompletedAt: string | null;
      pendingUriCount: number;
      oldestRecoverablePendingAt: string | null;
      lostPastRetentionCount: number;
      unagedPendingCount: number;
    }
  | { kind: "unavailable"; detail: string }
  | { kind: "protocol"; detail: string };

export function verdictMetadataStatus(args: {
  subject: string;
  observation: MetadataStatusObservation;
  nowMs: number;
  staleAfterMs: number;
  recoverablePendingBoundMs: number;
}): Finding[] {
  const { observation } = args;
  const expectedFresh = `lastPassCompletedAt within ${args.staleAfterMs / 3_600_000} h`;
  const expectedRecoverable = `oldestRecoverablePendingAt within ${args.recoverablePendingBoundMs / 3_600_000} h (or null)`;
  if (observation.kind !== "status") {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        "a status body with lastPassCompletedAt and oldestRecoverablePendingAt",
        `${observation.kind}: ${observation.detail}`,
      ),
    ];
  }
  if (observation.lastPassCompletedAt == null) {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        expectedFresh,
        "lastPassCompletedAt = null",
      ),
    ];
  }
  const at = Date.parse(observation.lastPassCompletedAt);
  if (!Number.isFinite(at)) {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        expectedFresh,
        `lastPassCompletedAt = ${observation.lastPassCompletedAt} (not a time)`,
      ),
    ];
  }
  const ageMs = args.nowMs - at;
  if (ageMs > args.staleAfterMs) {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        expectedFresh,
        `lastPassCompletedAt = ${observation.lastPassCompletedAt} (${Math.floor(ageMs / 60_000)} min ago)`,
      ),
    ];
  }

  const oldest = observation.oldestRecoverablePendingAt;
  if (oldest == null) return [];
  const oldestAt = Date.parse(oldest);
  if (!Number.isFinite(oldestAt)) {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        expectedRecoverable,
        `oldestRecoverablePendingAt = ${oldest} (not a time)`,
      ),
    ];
  }
  const pendingAgeMs = args.nowMs - oldestAt;
  if (pendingAgeMs > args.recoverablePendingBoundMs) {
    return [
      finding(
        "metadata-status",
        "metadata-status",
        args.subject,
        expectedRecoverable,
        `oldestRecoverablePendingAt = ${oldest} (${Math.floor(pendingAgeMs / 60_000)} min ago); lostPastRetentionCount = ${observation.lostPastRetentionCount}`,
      ),
    ];
  }
  return [];
}

// ----------------------------------------------------------------- vincent

export type VincentObservation =
  | {
      kind: "decoded";
      valid: boolean;
      attributeCount: number;
      errors: readonly { code: string; message: string }[];
    }
  | { kind: "threw"; message: string };

export function verdictVincent(args: {
  vin: string;
  observation: VincentObservation;
}): Finding[] {
  const { observation } = args;
  const expected =
    "valid VIN decoded through the Merkle-verified dataset with at least one attribute and no errors";
  if (observation.kind === "threw") {
    return [finding("vincent", "vincent-decode", args.vin, expected, `threw: ${observation.message}`)];
  }
  if (
    observation.valid &&
    observation.errors.length === 0 &&
    observation.attributeCount > 0
  ) {
    return [];
  }
  const errors =
    observation.errors.length > 0
      ? observation.errors.map((e) => `${e.code}: ${e.message}`).join("; ")
      : "none";
  return [
    finding(
      "vincent",
      "vincent-decode",
      args.vin,
      expected,
      `valid=${observation.valid}, attributes=${observation.attributeCount}, errors=${errors}`,
    ),
  ];
}

// ------------------------------------------------------------------ evm rpc

export type RpcObservation =
  | { kind: "chain-id"; chainId: number }
  | { kind: "error"; message: string };

export function verdictEvmRpc(args: {
  url: string;
  expectedChainId: number;
  observation: RpcObservation;
}): Finding[] {
  const { observation } = args;
  const expected = `eth_chainId = ${args.expectedChainId}`;
  if (observation.kind === "error") {
    return [finding("evm-rpc", "evm-rpc-chain-id", args.url, expected, `error: ${observation.message}`)];
  }
  if (observation.chainId !== args.expectedChainId) {
    return [
      finding(
        "evm-rpc",
        "evm-rpc-chain-id",
        args.url,
        expected,
        `eth_chainId = ${observation.chainId}`,
      ),
    ];
  }
  return [];
}

/**
 * Registry ↔ probe targets: every probed URL is a registered `evm-rpc` base,
 * and every registered `evm-rpc` base is probed.
 */
export function verdictEvmRpcRegistry(args: {
  targetUrls: readonly string[];
  entries: readonly ProviderEntry[];
  match: (url: string) => ProviderEntry | undefined;
}): Finding[] {
  const out: Finding[] = [];
  const covered = new Set<string>();
  for (const url of args.targetUrls) {
    const entry = args.match(url);
    if (entry == null || entry.canary !== "evm-rpc") {
      out.push(
        finding(
          "evm-rpc",
          "evm-rpc-registry",
          url,
          "RPC URL registered with the evm-rpc canary",
          entry == null ? "no registry entry" : `registry entry ${entry.id} has canary ${entry.canary ?? "none"}`,
        ),
      );
    } else {
      covered.add(entry.id);
    }
  }
  for (const entry of args.entries) {
    if (entry.canary === "evm-rpc" && !covered.has(entry.id)) {
      out.push(
        finding(
          "evm-rpc",
          "evm-rpc-registry",
          entry.id,
          "registered evm-rpc base probed by the canary",
          "no probe target",
        ),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------- chainlink

export type FeedObservation =
  | { kind: "round"; answer: bigint; updatedAtSec: bigint }
  | { kind: "error"; message: string };

export function verdictChainlinkFeed(args: {
  subject: string;
  feed: string;
  /** Tolerance the deployed contract holds for this feed, read on chain. */
  toleranceSeconds: number;
  nowSec: bigint;
  observation: FeedObservation;
}): Finding[] {
  const { observation } = args;
  const expected = `feed ${args.feed} updated within ${args.toleranceSeconds} s (contract tolerance)`;
  if (observation.kind === "error") {
    return [finding("chainlink", "chainlink-feed", args.subject, expected, `error: ${observation.message}`)];
  }
  if (observation.answer <= 0n) {
    return [
      finding("chainlink", "chainlink-feed", args.subject, expected, `answer = ${observation.answer}`),
    ];
  }
  const age = args.nowSec - observation.updatedAtSec;
  if (age > BigInt(args.toleranceSeconds)) {
    return [
      finding(
        "chainlink",
        "chainlink-feed",
        args.subject,
        expected,
        `age ${age} s (updatedAt ${observation.updatedAtSec})`,
      ),
    ];
  }
  return [];
}

export function verdictChainlinkRead(args: {
  subject: string;
  message: string;
}): Finding[] {
  return [
    finding(
      "chainlink",
      "chainlink-config",
      args.subject,
      "feed and tolerance readable from the deployed FixedPriceConsignment",
      `error: ${args.message}`,
    ),
  ];
}

// ------------------------------------------------- photon, rates, icons, map

export type PhotonObservation =
  | { kind: "places"; count: number }
  | { kind: "threw"; message: string };

export function verdictPhoton(args: {
  query: string;
  observation: PhotonObservation;
}): Finding[] {
  const { observation } = args;
  const expected = "at least one normalized place";
  if (observation.kind === "threw") {
    return [finding("photon", "photon-suggest", args.query, expected, `threw: ${observation.message}`)];
  }
  return observation.count > 0
    ? []
    : [finding("photon", "photon-suggest", args.query, expected, "0 places")];
}

export function verdictCoinGecko(args: {
  rates: Readonly<Record<string, bigint | null>>;
  required: readonly string[];
}): Finding[] {
  const missing = args.required.filter((k) => args.rates[k] == null);
  return missing.length === 0
    ? []
    : [
        finding(
          "coingecko",
          "coingecko-rates",
          "fetchCoinGeckoRates",
          `parsed rates: ${args.required.join(", ")}`,
          `missing: ${missing.join(", ")}`,
        ),
      ];
}

export type HttpProbeObservation =
  | { kind: "response"; status: number; contentType: string | null }
  | { kind: "error"; message: string };

export function verdictHttpProbe(args: {
  canary: ProviderCanaryId;
  check: string;
  subject: string;
  contentTypePrefix: string;
  observation: HttpProbeObservation;
}): Finding[] {
  const { observation } = args;
  const expected = `HTTP 200 with content type ${args.contentTypePrefix}*`;
  if (observation.kind === "error") {
    return [finding(args.canary, args.check, args.subject, expected, `error: ${observation.message}`)];
  }
  if (
    observation.status !== 200 ||
    !(observation.contentType ?? "").toLowerCase().startsWith(args.contentTypePrefix)
  ) {
    return [
      finding(
        args.canary,
        args.check,
        args.subject,
        expected,
        `HTTP ${observation.status}, content type ${observation.contentType ?? "none"}`,
      ),
    ];
  }
  return [];
}

// ------------------------------------------------------- indexer liveness

export type IndexerReadyObservation =
  | { kind: "ready"; status: number }
  | { kind: "unavailable"; detail: string };

export type IndexerStatusChain = {
  /** Ponder chain name from `/status` object keys. */
  name: string;
  id: number;
  /** Unix seconds from `/status` `block.timestamp`. */
  blockTimestampSec: number;
};

export type IndexerStatusObservation =
  | { kind: "status"; chains: readonly IndexerStatusChain[] }
  | { kind: "unavailable"; detail: string }
  | { kind: "protocol"; detail: string };

/**
 * `/ready` must be HTTP 200; every required commercial EIP-155 id must appear
 * in `/status` (matched by `id`); each newest indexed block timestamp must be
 * within `freshnessMs` of `nowMs`.
 */
export function verdictIndexerLiveness(args: {
  ready: IndexerReadyObservation;
  status: IndexerStatusObservation;
  requiredChainIds: readonly number[];
  nowMs: number;
  freshnessMs: number;
}): Finding[] {
  const out: Finding[] = [];
  const readyExpected = "GET /ready answers HTTP 200";
  if (args.ready.kind === "unavailable") {
    out.push(
      finding(
        "indexer-liveness",
        "indexer-ready",
        "GET /ready",
        readyExpected,
        `unavailable: ${args.ready.detail}`,
      ),
    );
  } else if (args.ready.status !== 200) {
    out.push(
      finding(
        "indexer-liveness",
        "indexer-ready",
        "GET /ready",
        readyExpected,
        `HTTP ${args.ready.status}`,
      ),
    );
  }

  if (args.status.kind !== "status") {
    out.push(
      finding(
        "indexer-liveness",
        "indexer-status",
        "GET /status",
        "a /status body naming each commercial EVM chain with block.timestamp",
        `${args.status.kind}: ${args.status.detail}`,
      ),
    );
    return out;
  }

  const byId = new Map<number, IndexerStatusChain>();
  for (const chain of args.status.chains) {
    byId.set(chain.id, chain);
  }

  const freshnessMin = args.freshnessMs / 60_000;
  const expectedFresh = `newest indexed block.timestamp within ${freshnessMin} min`;

  for (const chainId of args.requiredChainIds) {
    const chain = byId.get(chainId);
    if (chain == null) {
      out.push(
        finding(
          "indexer-liveness",
          "indexer-status",
          `chainId ${chainId}`,
          `/status names commercial chain id ${chainId}`,
          "chain missing from /status",
        ),
      );
      continue;
    }
    const ageMs = args.nowMs - chain.blockTimestampSec * 1000;
    if (ageMs > args.freshnessMs) {
      out.push(
        finding(
          "indexer-liveness",
          "indexer-status",
          chain.name,
          expectedFresh,
          `block.timestamp = ${chain.blockTimestampSec} (${Math.floor(ageMs / 60_000)} min ago)`,
        ),
      );
    }
  }
  return out;
}

// ------------------------------------------------------------ layerzero wire

export type LayerZeroWireObservation =
  | {
      kind: "ran";
      /** §7.6 assertion failures from the read-only wire check. */
      wireErrors: readonly string[];
      /** Live metadata API parse failure, or null when it parsed. */
      metadataError: string | null;
    }
  | { kind: "threw"; message: string };

export function verdictLayerZeroWire(args: {
  observation: LayerZeroWireObservation;
}): Finding[] {
  const { observation } = args;
  const subject = "bridge:wire:read-only";
  if (observation.kind === "threw") {
    return [
      finding(
        "layerzero-wire",
        "layerzero-wire",
        subject,
        "read-only wire check completes",
        `threw: ${observation.message}`,
      ),
    ];
  }
  const out: Finding[] = [];
  if (observation.wireErrors.length > 0) {
    out.push(
      finding(
        "layerzero-wire",
        "layerzero-wire",
        subject,
        "§7.6 asserts: PASS",
        observation.wireErrors.join("; "),
      ),
    );
  }
  if (observation.metadataError != null) {
    out.push(
      finding(
        "layerzero-wire",
        "layerzero-metadata",
        "metadata API",
        "live metadata fetched and narrowed by the snapshot builder",
        observation.metadataError,
      ),
    );
  }
  return out;
}
