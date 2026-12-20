/**
 * Sole owner of Ponder RPC capability probing (ADR 0022 / #145).
 *
 * - End-to-end path (`probeErpcEndToEnd`): deploy preflight through eRPC
 *   (`commercialErpcRpcUrl`) — start block + getLogs window the writer uses.
 * - Table path (`probeErpcUpstreamTable`): ADR 0022 §b admission of the
 *   production eRPC upstream table (primary vs protected; null/empty never admitted).
 */
import {
  type ErpcConfigTable,
  type ErpcUpstreamRole,
  type ErpcUpstreamRow,
  PRODUCTION_ERPC_UPSTREAM_TABLE,
  productionErpcUpstreamChainIds,
} from "../../lib/architecture/erpc-upstream-config.js";
import {
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcRpcUrl,
} from "../../lib/architecture/erpc-writer-transport.js";
import {
  commercialIndexFromBlock,
  commercialPonderRegistryAddresses,
} from "./ponder-env.js";
import { SEPOLIA_CHAIN_ID, SPOKE_CHAIN_ID } from "./load-deployment.js";

/** Per-request bound for probe JSON-RPC (ADR 0012). */
export const PONDER_RPC_PROBE_TIMEOUT_MS = 10_000;

export type PonderRpcProbeVerdict =
  | "ok"
  | "chain_mismatch"
  | "history_pruned"
  | "window_rejected"
  | "rate_limited"
  /**
   * eRPC upstream budget / rate-limit rule exhausted (ADR 0022 §h / #138).
   * Distinct from ADR 0013 `rate_limited` (tip contention; does not refuse).
   */
  | "budget_exhausted"
  | "log_set_mismatch"
  | "unreachable"
  | "rpc_error"
  | "empty_reference"
  /** Head-only (or candidate) answered empty/null below its floor — never admit. */
  | "silent_prune";

/**
 * Sole owner of ADR 0013 deploy-refusal classification for probe verdicts.
 * Exhaustive: a new verdict must be classified here.
 */
export function ponderRpcProbeVerdictRefusesDeploy(
  verdict: PonderRpcProbeVerdict,
): boolean {
  switch (verdict) {
    case "ok":
    case "rate_limited":
      return false;
    case "chain_mismatch":
    case "history_pruned":
    case "budget_exhausted":
    case "window_rejected":
    case "log_set_mismatch":
    case "empty_reference":
    case "silent_prune":
    case "unreachable":
    case "rpc_error":
      return true;
    default: {
      const _exhaustive: never = verdict;
      return _exhaustive;
    }
  }
}

export type PonderRpcProviderResult = {
  url: string;
  chainId: number;
  verdict: PonderRpcProbeVerdict;
  detail?: string;
};

export type PonderRpcProbeResult = {
  chainId: number;
  startBlock: number;
  window: number;
  addresses: `0x${string}`[];
  providers: PonderRpcProviderResult[];
  ok: boolean;
};

export type PonderRpcProbeDeps = {
  fetch?: typeof globalThis.fetch;
  /** Override eRPC URL derivation (tests / host-mapped evidence). */
  rpcUrl?: (chainId: number) => string;
};

export type ErpcUpstreamProbeResult = {
  id: string;
  url: string;
  chainId: number;
  role: ErpcUpstreamRole;
  configuredFloor: number;
  measuredFloor?: number;
  /** Endpoint head (`eth_blockNumber`) when the head-floor path read it. */
  head?: number;
  verdict: PonderRpcProbeVerdict;
  /** True when the upstream may sit in the production table under its role. */
  admitted: boolean;
  detail?: string;
};

export type ErpcUpstreamTableProbeResult = {
  chainId: number;
  startBlock: number;
  window: number;
  addresses: `0x${string}`[];
  upstreams: ErpcUpstreamProbeResult[];
  ok: boolean;
};

export type ErpcUpstreamProbeDeps = {
  fetch?: typeof globalThis.fetch;
  table?: ErpcConfigTable;
  /** Override start block (tests). */
  startBlock?: number;
  /** Override getLogs window (tests). */
  window?: number;
  /** Override registry addresses (tests). */
  addresses?: `0x${string}`[];
};

type JsonRpcResponse = {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

function toHexBlock(n: number): string {
  return `0x${n.toString(16)}`;
}

function canonicalizeLogs(logs: unknown): string {
  if (!Array.isArray(logs)) return JSON.stringify(logs);
  const normalized = logs.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const e = entry as Record<string, unknown>;
    return {
      address: typeof e.address === "string" ? e.address.toLowerCase() : e.address,
      topics: e.topics,
      data: e.data,
      blockNumber: e.blockNumber,
      transactionHash: e.transactionHash,
      logIndex: e.logIndex,
    };
  });
  return JSON.stringify(normalized);
}

const WINDOW_REJECTED_PATTERNS = [
  /limited to a \d+ range/i,
  /exceeded max allowed range/i,
  /maximum allowed number of requested blocks/i,
  /block range limit exceeded/i,
  /ranges over .+ not supported/i,
] as const;

export function isWindowRejectedMessage(message: string): boolean {
  return WINDOW_REJECTED_PATTERNS.some((re) => re.test(message));
}

function parseHexQuantity(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    return undefined;
  }
  const n = Number.parseInt(value, 16);
  return Number.isFinite(n) ? n : undefined;
}

/** Rate limit is the only error class the head-floor path still reads from text. */
function isRateLimitedFailure(
  httpStatus: number,
  body: JsonRpcResponse,
): boolean {
  if (httpStatus === 429) return true;
  if (!body.error) return false;
  return classifyRpcFailure(httpStatus, body) === "rate_limited";
}

/** Step bound for lowest-served-block bisection: ceil(log2(span)). */
function bisectionStepBound(span: number): number {
  if (span <= 1) return 0;
  return Math.ceil(Math.log2(span));
}

async function jsonRpc(
  fetchFn: typeof globalThis.fetch,
  url: string,
  method: string,
  params: unknown[],
): Promise<{ httpStatus: number; body: JsonRpcResponse }> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(PONDER_RPC_PROBE_TIMEOUT_MS),
  });
  const text = await res.text();
  let body: JsonRpcResponse;
  try {
    body = JSON.parse(text) as JsonRpcResponse;
  } catch {
    body = {
      error: { message: `non_json_body status=${res.status}` },
    };
  }
  return { httpStatus: res.status, body };
}

/** eRPC cause codes that mean an upstream budget / capacity rule fired. */
const ERPC_BUDGET_CAUSE_RE =
  /ErrUpstreamRateLimitRuleExceeded|ErrEndpointCapacityExceeded|ErrNetworkRateLimitRuleExceeded|ErrProjectRateLimitRuleExceeded|ErrAuthRateLimitRuleExceeded/i;

/** True missing / below-floor codes — not bare RequestSkipped (says nothing about history). */
const ERPC_MISSING_LEAF_RE =
  /ErrEndpointMissingData|ErrUpstreamBlockUnavailable/i;

/** Transport / timeout / server failure on an asked upstream. */
const ERPC_TRANSPORT_LEAF_RE =
  /ErrEndpointTransportFailure|ErrEndpointServerSideException|ErrEndpointRequestTimeout|ErrUpstreamRequest\b/i;

/** SummarizeCauses bucket labels on ErrUpstreamsExhausted.message. */
const ERPC_SUMMARY_BUDGET_RE = /\b\d+\s+upstream\s+rateLimit\b/i;
const ERPC_SUMMARY_TRANSPORT_RE = /\b\d+\s+upstream\s+transport\b/i;
const ERPC_SUMMARY_MISSING_RE =
  /\b\d+\s+upstream\s+(?:missing|unsynced|not synced)\b/i;

type ErpcAttemptKind = "budget" | "missing" | "transport" | "other";

/**
 * Collect string cause codes from an eRPC JSON-RPC `error.data` tree.
 */
export function collectErpcCauseCodes(data: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (value == null) return;
    if (typeof value === "string") {
      if (/^Err[A-Za-z0-9]+$/.test(value) || value.startsWith("Err")) {
        out.push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (typeof obj.code === "string") out.push(obj.code);
      if (typeof obj.Code === "string") out.push(obj.Code);
      for (const v of Object.values(obj)) walk(v);
    }
  };
  walk(data);
  return out;
}

function erpcAttemptKind(node: unknown): ErpcAttemptKind {
  const codes = collectErpcCauseCodes(node);
  if (codes.some((c) => ERPC_BUDGET_CAUSE_RE.test(c))) return "budget";
  // Below-floor / missing leaves win over a wrapping RequestSkipped.
  if (codes.some((c) => ERPC_MISSING_LEAF_RE.test(c))) return "missing";
  if (codes.some((c) => ERPC_TRANSPORT_LEAF_RE.test(c))) return "transport";
  return "other";
}

/**
 * Locate `ErrUpstreamsExhausted` wherever it sits under `error.data`
 * (eRPC may wrap it in `ErrFailsafeRetryExceeded` after network retries).
 * Mirrors eRPC's findUpstreamsExhausted.
 */
export function findUpstreamsExhausted(
  node: unknown,
): Record<string, unknown> | null {
  if (node == null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findUpstreamsExhausted(item);
      if (found) return found;
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  if (
    obj.code === "ErrUpstreamsExhausted" ||
    obj.Code === "ErrUpstreamsExhausted"
  ) {
    return obj;
  }
  if ("cause" in obj) {
    const found = findUpstreamsExhausted(obj.cause);
    if (found) return found;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === "cause" || key === "code" || key === "Code" || key === "message") {
      continue;
    }
    const found = findUpstreamsExhausted(value);
    if (found) return found;
  }
  return null;
}

/** Per-upstream attempt nodes from an ErrUpstreamsExhausted node. */
function erpcAttemptsFromExhausted(
  exhausted: Record<string, unknown>,
): unknown[] {
  const cause = exhausted.cause;
  if (Array.isArray(cause)) return cause;
  if (cause != null) return [cause];
  return [];
}

/**
 * Classify from eRPC `error.data` cause tree (#138).
 *
 * Attempts are the `cause` list of the `ErrUpstreamsExhausted` node wherever
 * it sits under `error.data` (including under `ErrFailsafeRetryExceeded`).
 * A tree with no such node falls through to SummarizeCauses summary rules.
 *
 * Rules (one each):
 * - `budget_exhausted` — any asked upstream's cause is a budget / capacity rule.
 * - `history_pruned` — every asked upstream answered missing data or below its
 *   floor; none failed on transport / timeout / server error. Bare
 *   `ErrUpstreamRequestSkipped` alone is not missing history.
 * - `unreachable` — otherwise, any asked upstream failed on transport,
 *   timeout, or server error (including mixed with a below-floor peer).
 *
 * Returns null when the tree does not decide (fall through to non-eRPC rules).
 */
export function classifyErpcCauseTree(
  data: unknown,
  summaryMessage: string,
): "budget_exhausted" | "history_pruned" | "unreachable" | null {
  const exhausted = findUpstreamsExhausted(data);
  const attempts = exhausted ? erpcAttemptsFromExhausted(exhausted) : [];
  if (attempts.length > 0) {
    const kinds = attempts.map(erpcAttemptKind);
    if (kinds.includes("budget")) return "budget_exhausted";
    if (kinds.every((k) => k === "missing")) return "history_pruned";
    if (kinds.includes("transport")) return "unreachable";
  }

  // SummarizeCauses buckets when the exhausted node is absent or undecided.
  const summary =
    (exhausted && typeof exhausted.message === "string"
      ? exhausted.message
      : data != null &&
          typeof data === "object" &&
          typeof (data as { message?: unknown }).message === "string"
        ? (data as { message: string }).message
        : "") || summaryMessage;
  if (ERPC_SUMMARY_BUDGET_RE.test(summary) || ERPC_BUDGET_CAUSE_RE.test(summary)) {
    return "budget_exhausted";
  }
  if (ERPC_SUMMARY_TRANSPORT_RE.test(summary)) {
    return "unreachable";
  }
  if (ERPC_SUMMARY_MISSING_RE.test(summary)) {
    return "history_pruned";
  }
  return null;
}

/**
 * Classify a JSON-RPC / HTTP failure. Never defaults to window_rejected —
 * that verdict is reserved for explicit range-limit messages.
 *
 * Through eRPC (#138) decide from the full cause tree first (see
 * {@link classifyErpcCauseTree}). Plain tip-contention 429 / rate text
 * without budget causes → ADR 0013 `rate_limited` (does not refuse).
 */
function classifyRpcFailure(
  httpStatus: number,
  body: JsonRpcResponse,
): Exclude<
  PonderRpcProbeVerdict,
  "ok" | "log_set_mismatch" | "chain_mismatch" | "empty_reference" | "silent_prune"
> {
  const msg = body.error?.message ?? "";
  const msgLower = msg.toLowerCase();
  const code = body.error?.code;
  const data = body.error?.data;

  const fromTree = classifyErpcCauseTree(data, msg);
  if (fromTree) return fromTree;

  if (
    httpStatus === 429 ||
    msgLower.includes("rate") ||
    msgLower.includes("too many") ||
    code === 429
  ) {
    return "rate_limited";
  }
  if (
    msgLower.includes("prun") ||
    msgLower.includes("history") ||
    msgLower.includes("missing trie") ||
    msgLower.includes("not available") ||
    msgLower.includes("first available") ||
    msgLower.includes("earliest available")
  ) {
    return "history_pruned";
  }
  if (isWindowRejectedMessage(msg)) {
    return "window_rejected";
  }
  return "rpc_error";
}

export function commercialPonderProbeChainIds(): readonly number[] {
  return [SEPOLIA_CHAIN_ID, SPOKE_CHAIN_ID];
}

/**
 * Probe one commercial chain through eRPC (writer path): eth_chainId,
 * eth_getBlockByNumber(start), eth_getLogs over the writer window.
 */
export async function probeErpcEndToEnd(
  chainId: number,
  deps?: PonderRpcProbeDeps,
): Promise<PonderRpcProbeResult> {
  const fetchFn = deps?.fetch ?? globalThis.fetch.bind(globalThis);
  const url = (deps?.rpcUrl ?? commercialErpcRpcUrl)(chainId);
  const addresses = commercialPonderRegistryAddresses(chainId);
  const startBlock = commercialIndexFromBlock(chainId);
  const window = commercialErpcGetLogsMaxAllowedRange(chainId);
  const toBlock = startBlock + window - 1;

  let verdict: PonderRpcProbeVerdict = "ok";
  let detail: string | undefined;

  try {
    const chainRes = await jsonRpc(fetchFn, url, "eth_chainId", []);
    if (chainRes.httpStatus === 429 || chainRes.body.error) {
      verdict = classifyRpcFailure(chainRes.httpStatus, chainRes.body);
      detail = chainRes.body.error?.message ?? `http ${chainRes.httpStatus}`;
    } else {
      const reported = Number.parseInt(String(chainRes.body.result), 16);
      if (reported !== chainId) {
        verdict = "chain_mismatch";
        detail = `reported_chain_id=${reported}`;
      }
    }

    if (verdict === "ok") {
      const blockRes = await jsonRpc(fetchFn, url, "eth_getBlockByNumber", [
        toHexBlock(startBlock),
        false,
      ]);
      if (blockRes.httpStatus === 429) {
        verdict = "rate_limited";
        detail = `http ${blockRes.httpStatus}`;
      } else if (blockRes.body.error) {
        verdict = classifyRpcFailure(blockRes.httpStatus, blockRes.body);
        detail = blockRes.body.error.message;
      } else if (blockRes.body.result == null) {
        verdict = "history_pruned";
        detail = `eth_getBlockByNumber(${startBlock}) returned null`;
      } else {
        const block = blockRes.body.result as { number?: string };
        const got = Number.parseInt(String(block.number), 16);
        if (got !== startBlock) {
          verdict = "history_pruned";
          detail = `block_number_mismatch got=${got} want=${startBlock}`;
        }
      }
    }

    if (verdict === "ok") {
      const logsRes = await jsonRpc(fetchFn, url, "eth_getLogs", [
        {
          fromBlock: toHexBlock(startBlock),
          toBlock: toHexBlock(toBlock),
          address: addresses,
        },
      ]);
      if (logsRes.httpStatus === 429) {
        verdict = "rate_limited";
        detail = `http ${logsRes.httpStatus}`;
      } else if (logsRes.body.error) {
        verdict = classifyRpcFailure(logsRes.httpStatus, logsRes.body);
        detail = logsRes.body.error.message;
      } else if (!Array.isArray(logsRes.body.result)) {
        verdict = "rpc_error";
        detail = "eth_getLogs result is not an array";
      } else if (logsRes.body.result.length === 0) {
        verdict = "empty_reference";
        detail = "eth_getLogs returned no logs for registry addresses";
      }
    }
  } catch (err) {
    verdict = "unreachable";
    detail = err instanceof Error ? err.message : String(err);
  }

  const providers: PonderRpcProviderResult[] = [
    {
      url,
      chainId,
      verdict,
      ...(detail ? { detail } : {}),
    },
  ];

  return {
    chainId,
    startBlock,
    window,
    addresses,
    providers,
    ok: providers.every((p) => p.verdict === "ok"),
  };
}

/** Deploy preflight: start block of every commercial chain through eRPC. */
export async function probeAllCommercialPonderRpcs(
  deps?: PonderRpcProbeDeps,
): Promise<PonderRpcProbeResult[]> {
  const out: PonderRpcProbeResult[] = [];
  for (const chainId of commercialPonderProbeChainIds()) {
    out.push(await probeErpcEndToEnd(chainId, deps));
  }
  return out;
}

/** Full-history admission (primary floor 0 or protected): must serve start + logs. */
async function probeFullHistoryUpstream(
  row: ErpcUpstreamRow,
  startBlock: number,
  _networkWindow: number,
  addresses: `0x${string}`[],
  fetchFn: typeof globalThis.fetch,
): Promise<ErpcUpstreamProbeResult> {
  // Admit at the upstream's own split threshold (ADR 0022 Context 4).
  // The network getLogsMaxAllowedRange is what Ponder asks eRPC; eRPC splits.
  const window = row.getLogsAutoSplittingRangeThreshold;
  const toBlock = startBlock + window - 1;
  let verdict: PonderRpcProbeVerdict = "ok";
  let detail: string | undefined;

  try {
    const chainRes = await jsonRpc(fetchFn, row.endpoint, "eth_chainId", []);
    if (chainRes.httpStatus === 429 || chainRes.body.error) {
      verdict = classifyRpcFailure(chainRes.httpStatus, chainRes.body);
      detail = chainRes.body.error?.message ?? `http ${chainRes.httpStatus}`;
    } else {
      const reported = Number.parseInt(String(chainRes.body.result), 16);
      if (reported !== row.chainId) {
        verdict = "chain_mismatch";
        detail = `reported_chain_id=${reported}`;
      }
    }

    if (verdict === "ok") {
      const blockRes = await jsonRpc(fetchFn, row.endpoint, "eth_getBlockByNumber", [
        toHexBlock(startBlock),
        false,
      ]);
      if (blockRes.httpStatus === 429) {
        verdict = "rate_limited";
        detail = `http ${blockRes.httpStatus}`;
      } else if (blockRes.body.error) {
        verdict = classifyRpcFailure(blockRes.httpStatus, blockRes.body);
        detail = blockRes.body.error.message;
      } else if (blockRes.body.result == null) {
        verdict = "history_pruned";
        detail = `eth_getBlockByNumber(${startBlock}) returned null`;
      } else {
        const block = blockRes.body.result as { number?: string };
        const got = Number.parseInt(String(block.number), 16);
        if (got !== startBlock) {
          verdict = "history_pruned";
          detail = `block_number_mismatch got=${got} want=${startBlock}`;
        }
      }
    }

    if (verdict === "ok") {
      const logsRes = await jsonRpc(fetchFn, row.endpoint, "eth_getLogs", [
        {
          fromBlock: toHexBlock(startBlock),
          toBlock: toHexBlock(toBlock),
          address: addresses,
        },
      ]);
      if (logsRes.httpStatus === 429) {
        verdict = "rate_limited";
        detail = `http ${logsRes.httpStatus}`;
      } else if (logsRes.body.error) {
        verdict = classifyRpcFailure(logsRes.httpStatus, logsRes.body);
        detail = logsRes.body.error.message;
      } else if (!Array.isArray(logsRes.body.result)) {
        verdict = "rpc_error";
        detail = "eth_getLogs result is not an array";
      } else if (logsRes.body.result.length === 0) {
        verdict = "empty_reference";
        detail = "eth_getLogs returned no logs for registry addresses";
      }
    }
  } catch (err) {
    verdict = "unreachable";
    detail = err instanceof Error ? err.message : String(err);
  }

  return {
    id: row.id,
    url: row.endpoint,
    chainId: row.chainId,
    role: row.role,
    configuredFloor: row.blockAvailabilityLower,
    verdict,
    admitted: verdict === "ok",
    ...(detail ? { detail } : {}),
  };
}

type HeadFloorStop = {
  verdict: PonderRpcProbeVerdict;
  detail: string;
};

type BlockRead =
  | { kind: "served" }
  | { kind: "unserved" }
  | { kind: "stop"; stop: HeadFloorStop };

/**
 * Read one numbered block for head-floor admission.
 * Served: result is that block. Unserved: any explicit error that is not a
 * rate limit. Null is `silent_prune`. Rate limit and transport stop the probe.
 */
async function readHeadFloorBlock(
  fetchFn: typeof globalThis.fetch,
  url: string,
  block: number,
): Promise<BlockRead> {
  const blockRes = await jsonRpc(fetchFn, url, "eth_getBlockByNumber", [
    toHexBlock(block),
    false,
  ]);
  if (isRateLimitedFailure(blockRes.httpStatus, blockRes.body)) {
    return {
      kind: "stop",
      stop: {
        verdict: "rate_limited",
        detail:
          blockRes.body.error?.message ?? `http ${blockRes.httpStatus}`,
      },
    };
  }
  if (blockRes.body.result == null && !blockRes.body.error) {
    return {
      kind: "stop",
      stop: {
        verdict: "silent_prune",
        detail: `eth_getBlockByNumber(${block}) returned null — never admit`,
      },
    };
  }
  if (blockRes.body.error) {
    return { kind: "unserved" };
  }
  const got = parseHexQuantity(
    (blockRes.body.result as { number?: unknown } | null)?.number,
  );
  if (got !== block) {
    return {
      kind: "stop",
      stop: {
        verdict: "rpc_error",
        detail: `block_number_mismatch got=${got ?? "none"} want=${block}`,
      },
    };
  }
  return { kind: "served" };
}

/**
 * Head-floor primary admission (ADR 0022 §b): measure the lowest served block
 * by bisection, confirm that floor and the tip, and require an explicit error
 * one block below the measured floor. Null or a log array below the floor is
 * `silent_prune`. The wording of a below-floor error is not read.
 */
async function probeHeadFloorUpstream(
  row: ErpcUpstreamRow,
  startBlock: number,
  fetchFn: typeof globalThis.fetch,
): Promise<ErpcUpstreamProbeResult> {
  const configuredFloor = row.blockAvailabilityLower;
  let verdict: PonderRpcProbeVerdict = "ok";
  let detail: string | undefined;
  let measuredFloor: number | undefined;
  let head: number | undefined;

  const stop = (next: HeadFloorStop): void => {
    verdict = next.verdict;
    detail = next.detail;
  };

  try {
    const chainRes = await jsonRpc(fetchFn, row.endpoint, "eth_chainId", []);
    if (chainRes.httpStatus === 429 || chainRes.body.error) {
      verdict = classifyRpcFailure(chainRes.httpStatus, chainRes.body);
      detail = chainRes.body.error?.message ?? `http ${chainRes.httpStatus}`;
    } else {
      const reported = Number.parseInt(String(chainRes.body.result), 16);
      if (reported !== row.chainId) {
        verdict = "chain_mismatch";
        detail = `reported_chain_id=${reported}`;
      }
    }

    if (verdict === "ok") {
      const headRes = await jsonRpc(fetchFn, row.endpoint, "eth_blockNumber", []);
      if (isRateLimitedFailure(headRes.httpStatus, headRes.body)) {
        stop({
          verdict: "rate_limited",
          detail: headRes.body.error?.message ?? `http ${headRes.httpStatus}`,
        });
      } else if (headRes.body.error) {
        verdict = classifyRpcFailure(headRes.httpStatus, headRes.body);
        detail = headRes.body.error.message;
      } else {
        const parsed = parseHexQuantity(headRes.body.result);
        if (parsed == null) {
          stop({
            verdict: "rpc_error",
            detail: "eth_blockNumber result is not a block quantity",
          });
        } else {
          head = parsed;
        }
      }
    }

    if (verdict === "ok" && head != null) {
      if (head < startBlock) {
        stop({
          verdict: "rpc_error",
          detail: `endpoint serves no block in [${startBlock}, ${head}]`,
        });
      } else {
        const tip = await readHeadFloorBlock(fetchFn, row.endpoint, head);
        if (tip.kind === "stop") {
          stop(tip.stop);
        } else if (tip.kind === "unserved") {
          stop({
            verdict: "rpc_error",
            detail: `eth_getBlockByNumber(${head}) was not served at the tip`,
          });
        }
      }
    }

    if (verdict === "ok" && head != null) {
      const startRead = await readHeadFloorBlock(
        fetchFn,
        row.endpoint,
        startBlock,
      );
      if (startRead.kind === "stop") {
        stop(startRead.stop);
      } else if (startRead.kind === "served") {
        measuredFloor = startBlock;
      } else {
        let lo = startBlock;
        let hi = head;
        const maxSteps = bisectionStepBound(head - startBlock + 1);
        let steps = 0;
        while (lo + 1 < hi) {
          steps += 1;
          if (steps > maxSteps) {
            stop({
              verdict: "rpc_error",
              detail: `floor bisection exceeded ${maxSteps} steps`,
            });
            break;
          }
          const mid = lo + Math.floor((hi - lo) / 2);
          const midRead = await readHeadFloorBlock(fetchFn, row.endpoint, mid);
          if (midRead.kind === "stop") {
            stop(midRead.stop);
            break;
          }
          if (midRead.kind === "served") hi = mid;
          else lo = mid;
        }
        if (verdict === "ok") measuredFloor = hi;
      }
    }

    if (verdict === "ok" && measuredFloor != null) {
      if (measuredFloor <= 0) {
        stop({
          verdict: "rpc_error",
          detail: "head-floor primary floor must be a positive block number",
        });
      } else {
        const atFloor = await readHeadFloorBlock(
          fetchFn,
          row.endpoint,
          measuredFloor,
        );
        if (atFloor.kind === "stop") {
          stop(atFloor.stop);
        } else if (atFloor.kind === "unserved") {
          stop({
            verdict: "rpc_error",
            detail: `eth_getBlockByNumber(${measuredFloor}) was not served at the measured floor`,
          });
        }
      }
    }

    if (verdict === "ok" && head != null) {
      const tip = await readHeadFloorBlock(fetchFn, row.endpoint, head);
      if (tip.kind === "stop") {
        stop(tip.stop);
      } else if (tip.kind === "unserved") {
        stop({
          verdict: "rpc_error",
          detail: `eth_getBlockByNumber(${head}) was not served at the tip`,
        });
      }
    }

    if (verdict === "ok" && measuredFloor != null && measuredFloor > 0) {
      const below = measuredFloor - 1;
      const belowBlock = await readHeadFloorBlock(
        fetchFn,
        row.endpoint,
        below,
      );
      if (belowBlock.kind === "stop") {
        stop(belowBlock.stop);
      } else if (belowBlock.kind === "served") {
        stop({
          verdict: "rpc_error",
          detail: `eth_getBlockByNumber(${below}) succeeded below measured floor ${measuredFloor}`,
        });
      } else {
        const logsRes = await jsonRpc(fetchFn, row.endpoint, "eth_getLogs", [
          {
            fromBlock: toHexBlock(below),
            toBlock: toHexBlock(below),
          },
        ]);
        if (isRateLimitedFailure(logsRes.httpStatus, logsRes.body)) {
          stop({
            verdict: "rate_limited",
            detail: logsRes.body.error?.message ?? `http ${logsRes.httpStatus}`,
          });
        } else if (Array.isArray(logsRes.body.result) && !logsRes.body.error) {
          stop({
            verdict: "silent_prune",
            detail: `eth_getLogs below floor returned array (len=${logsRes.body.result.length}) — never admit`,
          });
        } else if (!logsRes.body.error) {
          stop({
            verdict: "rpc_error",
            detail: "eth_getLogs below floor returned neither error nor array",
          });
        }
        // Any other error below the floor is a refusal, whatever its text.
      }
    }
  } catch (err) {
    verdict = "unreachable";
    detail = err instanceof Error ? err.message : String(err);
  }

  const admitted = verdict === "ok";
  return {
    id: row.id,
    url: row.endpoint,
    chainId: row.chainId,
    role: row.role,
    configuredFloor,
    ...(measuredFloor != null ? { measuredFloor } : {}),
    ...(head != null ? { head } : {}),
    verdict,
    admitted,
    ...(detail ? { detail } : {}),
  };
}

/**
 * Probe every upstream in the eRPC table for one chain (ADR 0022 §b).
 * Floor 0 (primary or protected): must serve start. Floor >0 primary: explicit refuse below.
 */
export async function probeErpcUpstreamTableForChain(
  chainId: number,
  deps?: ErpcUpstreamProbeDeps,
): Promise<ErpcUpstreamTableProbeResult> {
  const table = deps?.table ?? PRODUCTION_ERPC_UPSTREAM_TABLE;
  const fetchFn = deps?.fetch ?? globalThis.fetch.bind(globalThis);
  const startBlock = deps?.startBlock ?? commercialIndexFromBlock(chainId);
  const window =
    deps?.window ?? commercialErpcGetLogsMaxAllowedRange(chainId);
  const addresses =
    deps?.addresses ?? commercialPonderRegistryAddresses(chainId);
  const rows = table.upstreams.filter((r) => r.chainId === chainId);

  const upstreams: ErpcUpstreamProbeResult[] = [];
  for (const row of rows) {
    if (row.blockAvailabilityLower > 0) {
      if (row.role !== "primary") {
        upstreams.push({
          id: row.id,
          url: row.endpoint,
          chainId: row.chainId,
          role: row.role,
          configuredFloor: row.blockAvailabilityLower,
          verdict: "rpc_error",
          admitted: false,
          detail: "protected upstream must have floor 0 (full history)",
        });
        continue;
      }
      upstreams.push(await probeHeadFloorUpstream(row, startBlock, fetchFn));
    } else {
      upstreams.push(
        await probeFullHistoryUpstream(
          row,
          startBlock,
          window,
          addresses,
          fetchFn,
        ),
      );
    }
  }

  return {
    chainId,
    startBlock,
    window,
    addresses,
    upstreams,
    ok: upstreams.length > 0 && upstreams.every((u) => u.admitted),
  };
}

/** Probe the production (or injected) eRPC upstream table for every chain. */
export async function probeErpcUpstreamTable(
  deps?: ErpcUpstreamProbeDeps,
): Promise<ErpcUpstreamTableProbeResult[]> {
  const table = deps?.table ?? PRODUCTION_ERPC_UPSTREAM_TABLE;
  const chainIds =
    deps?.table != null
      ? [
          ...new Set(table.upstreams.map((r) => r.chainId)),
        ].sort((a, b) => a - b)
      : productionErpcUpstreamChainIds();
  const out: ErpcUpstreamTableProbeResult[] = [];
  for (const chainId of chainIds) {
    out.push(await probeErpcUpstreamTableForChain(chainId, deps));
  }
  return out;
}
