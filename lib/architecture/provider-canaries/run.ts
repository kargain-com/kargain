/**
 * Live canary run: fetch through the product's own transports and hand the
 * responses to the pure verdicts. Nothing here decides pass or fail, and nothing
 * here keeps a pin, bound, tolerance, route or base of its own — every value is
 * read from its owner at run time. Read-only; no key, secret or repository
 * variable is used.
 *
 * The LayerZero wire canary lives in `scripts/` (it needs the wire tooling and
 * `lib/` must not import `scripts/`); it reuses the verdict from here.
 */

import { createPublicClient, http, stringToHex, zeroAddress } from "viem";

import { PROVIDERS, matchProviderBase, type ProviderCanaryId } from "@/lib/architecture/providers";
import type { CanaryResult, Finding } from "@/lib/architecture/provider-canaries/types";
import {
  verdictChainlinkFeed,
  verdictChainlinkRead,
  verdictCoinGecko,
  verdictEvmRpc,
  verdictEvmRpcRegistry,
  verdictGateway,
  verdictHttpProbe,
  verdictMetadataStatus,
  verdictNonEmpty,
  verdictPhoton,
  verdictTurboDeposit,
  verdictTurboPrice,
  verdictTurboUploadLimit,
  verdictVincent,
  type FeedObservation,
  type GatewayAttempt,
  type HttpProbeObservation,
  type MetadataStatusObservation,
  type PhotonObservation,
  type RpcObservation,
  type VincentObservation,
} from "@/lib/architecture/provider-canaries/verdicts";
import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { buildOsmEmbedUrl } from "@/lib/geo/osm-embed-url";
import { createPhotonPlaceDirectory } from "@/lib/geo/adapters/photon";
import { fetchCoinGeckoRates } from "@/lib/marketplace/coingecko-rates";
import { SETTLED_GATEWAY_CANARY_DOCUMENT_ID } from "@/lib/metadata-capture/gateway-canary-document";
import {
  createHttpCaptureWorld,
  httpFetchHeader,
  METADATA_CAPTURE_TIMEOUT_MS,
} from "@/lib/metadata-capture/http-gateway";
import { METADATA_CAPTURE_STALE_AFTER_MS } from "@/lib/metadata-capture/pass-timing";
import { fetchProvenDocument } from "@/lib/metadata-capture/run-pass";
import { signatureTypeFromLengths } from "@/lib/metadata-capture/signature-header";
import { createVincentDecoder } from "@/lib/passport/vin-decode";
import {
  EVM_REFERENCE_AMOUNT_BASE_UNITS,
  SVM_REFERENCE_AMOUNT_BASE_UNITS,
} from "@/lib/storage/storage-deposit";
import {
  STORAGE_SERVICES,
  type StoragePaymentToken,
  type StorageServiceId,
} from "@/lib/storage/storage-service-rows";
import { maxSignedPassportPhotoBytes } from "@/lib/storage/storage-upload";
import {
  turboGetInfo,
  turboGetPriceBytes,
  turboGetPriceToken,
  turboGetUploadInfo,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  COMMERCIAL_ACTIVE,
  commercialEip155Ids,
  requireEvmCommercialActive,
  type Eip155ChainId,
  type EvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { networkIconUrl } from "@/lib/web3/chain-icon-url";
import { getPublicClient } from "@/lib/web3/public-client";
import { routeById } from "@/lib/web3/ponder-endpoints";
import { PUBLIC_PONDER_ORIGIN } from "@/lib/web3/ponder-public-origin";
import {
  ETHEREUM_SEPOLIA_CHAIN_ID,
  ETHEREUM_SEPOLIA_PUBLIC_RPC,
  SEPOLIA_CHAIN_ID,
  SEPOLIA_PUBLIC_RPC,
} from "@/lib/web3/sepolia-addresses";
import { rpcUrlForChain } from "@/lib/web3/supported-chains";

export type CanaryFetch = typeof fetch;

export type RunOptions = {
  fetch?: CanaryFetch;
  nowMs?: () => number;
};

/**
 * Fixed canary VIN — must be present in the pinned Vincent dataset epoch
 * (`LIVE_VIN` in `test/vincent-integration.test.ts`).
 */
export const VINCENT_CANARY_VIN = "10RL00002LA123456";
const PHOTON_CANARY_QUERY = "Berlin";
const COINGECKO_REQUIRED_RATES = ["ethUsd", "eurUsd", "btcUsd"] as const;
const DISCOVERY_MAX_CANDIDATES = 20;
const HTTP_PROBE_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 15_000;
const CANARY_USER_AGENT = "KargainProviderCanary/1.0";

/**
 * Whether a read gateway keeps data (a settled id is pinned by the capture
 * owner) or purges it (the id is discovered in the same run, ADR 0020).
 * Exhaustive over the storage service ids: a new service must be classified.
 */
const GATEWAY_RETENTION: Record<StorageServiceId, "settled" | "sandbox"> = {
  "turbo-ardrive": "settled",
  "turbo-ario-sandbox": "sandbox",
};

/** Token → VM, exhaustive: decides the reference quote amount. */
const TOKEN_VM: Record<StoragePaymentToken, "evm" | "svm"> = {
  "base-eth": "evm",
  ethereum: "evm",
  solana: "svm",
};

function result(
  canary: ProviderCanaryId,
  check: string,
  subject: string,
  findings: Finding[],
): CanaryResult {
  return { canary, check, subject, findings };
}

async function safely(
  canary: ProviderCanaryId,
  check: string,
  subject: string,
  fn: () => Promise<CanaryResult[]>,
): Promise<CanaryResult[]> {
  try {
    return await fn();
  } catch (err) {
    return [
      result(canary, check, subject, [
        {
          canary,
          check,
          subject,
          expected: "canary completes",
          observed: `threw: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]),
    ];
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// -------------------------------------------------------------------- turbo

export async function runTurboCanaries(opts: RunOptions = {}): Promise<CanaryResult[]> {
  const fetchImpl = opts.fetch as unknown as TurboFetch | undefined;
  const photoBound = await maxSignedPassportPhotoBytes();
  const out: CanaryResult[] = [];
  const rows = Object.values(STORAGE_SERVICES);
  const empty = verdictNonEmpty("turbo-payment", "turbo-deposit", "storage service rows", rows.length);
  if (empty.length > 0) {
    return [result("turbo-payment", "turbo-deposit", "storage service rows", empty)];
  }
  for (const row of rows) {
    const info = await turboGetInfo({ paymentBase: row.paymentBase, fetchImpl });
    for (const [token, pinned] of Object.entries(row.pinnedDepositAddresses)) {
      out.push(
        result(
          "turbo-payment",
          "turbo-deposit",
          `${row.id}/${token}`,
          verdictTurboDeposit({ service: row.id, token, pinned, info }),
        ),
      );
      const t = token as StoragePaymentToken;
      const amount =
        TOKEN_VM[t] === "evm"
          ? EVM_REFERENCE_AMOUNT_BASE_UNITS
          : SVM_REFERENCE_AMOUNT_BASE_UNITS;
      const quote = await turboGetPriceToken({
        paymentBase: row.paymentBase,
        token: t,
        amountBaseUnits: amount,
        fetchImpl,
      });
      out.push(
        result(
          "turbo-payment",
          "turbo-price",
          `${row.id}/${token}`,
          verdictTurboPrice({ service: row.id, query: `${token}/${amount}`, result: quote }),
        ),
      );
    }
    const bytesQuote = await turboGetPriceBytes({
      paymentBase: row.paymentBase,
      bytes: photoBound,
      fetchImpl,
    });
    out.push(
      result(
        "turbo-payment",
        "turbo-price",
        `${row.id}/bytes`,
        verdictTurboPrice({ service: row.id, query: `bytes/${photoBound}`, result: bytesQuote }),
      ),
    );
    const upload = await turboGetUploadInfo({ uploadBase: row.uploadBase, fetchImpl });
    out.push(
      result(
        "turbo-upload",
        "turbo-upload",
        row.id,
        verdictTurboUploadLimit({ service: row.id, info: upload, photoBoundBytes: photoBound }),
      ),
    );
  }
  return out;
}

// ----------------------------------------------------------------- gateways

/**
 * Recent transaction ids from the gateway's own GraphQL index (no tag filter).
 * Sandbox data is purged after ~3 days and may include L1 txs the capture
 * owner cannot prove; the canary tries each id through the product proof path.
 */
const DISCOVERY_QUERY = `query Discover($first: Int!) {
  transactions(first: $first, sort: HEIGHT_DESC) {
    edges { node { id } }
  }
}`;

/** Recent item ids from the gateway's own GraphQL index. */
export async function discoverGatewayDocumentIds(
  gateway: string,
  fetchImpl: CanaryFetch,
): Promise<string[]> {
  const res = await fetchImpl(`${gateway.replace(/\/$/, "")}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: DISCOVERY_QUERY,
      variables: { first: DISCOVERY_MAX_CANDIDATES },
    }),
    signal: AbortSignal.timeout(METADATA_CAPTURE_TIMEOUT_MS),
  });
  if (!res.ok) return [];
  const json = (await res.json()) as {
    data?: { transactions?: { edges?: { node?: { id?: unknown } }[] } };
  };
  const ids: string[] = [];
  for (const edge of json.data?.transactions?.edges ?? []) {
    const id = edge.node?.id;
    if (typeof id === "string") ids.push(id);
  }
  return ids;
}

function b64urlByteLength(s: string): number {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(
    (s + pad).replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  ).length;
}

/**
 * Keep only ids whose GraphQL header has owner/signature lengths the capture
 * owner proves (ANS-104 types 3 and 4). Uses the product header transport.
 */
export async function filterProveableGatewayIds(
  gateway: string,
  ids: readonly string[],
  fetchImpl: CanaryFetch,
): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const header = await httpFetchHeader(gateway, id, {
      timeoutMs: METADATA_CAPTURE_TIMEOUT_MS,
      fetch: fetchImpl,
    });
    if (header.kind !== "header") continue;
    const ownerLen = b64urlByteLength(header.header.owner.key);
    const sigLen = b64urlByteLength(header.header.signature);
    if (signatureTypeFromLengths(ownerLen, sigLen) == null) continue;
    out.push(id);
  }
  return out;
}

export async function runGatewayCanaries(opts: RunOptions = {}): Promise<CanaryResult[]> {
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const world = createHttpCaptureWorld(fetchImpl);
  const out: CanaryResult[] = [];
  for (const row of Object.values(STORAGE_SERVICES)) {
    for (const gateway of row.readGateways) {
      const base = gateway.replace(/\/$/, "");
      let ids: string[];
      if (GATEWAY_RETENTION[row.id] === "settled") {
        ids = [SETTLED_GATEWAY_CANARY_DOCUMENT_ID];
      } else {
        try {
          const discovered = await discoverGatewayDocumentIds(base, fetchImpl);
          ids = await filterProveableGatewayIds(base, discovered, fetchImpl);
        } catch {
          ids = [];
        }
      }
      const attempts: GatewayAttempt[] = [];
      for (const id of ids) {
        const proven = await fetchProvenDocument(world, id, [base]);
        attempts.push({ id, result: proven });
        if (proven.doc != null) break;
      }
      out.push(
        result(
          "gateway",
          "gateway-proof",
          base,
          verdictGateway({
            gateway: base,
            attempts,
            emptyDetail:
              GATEWAY_RETENTION[row.id] === "sandbox"
                ? "gateway GraphQL listed transactions, but none had ANS-104 type 3/4 owner and signature lengths the capture owner proves"
                : undefined,
          }),
        ),
      );
    }
  }
  const empty = verdictNonEmpty("gateway", "gateway-proof", "read gateways", out.length);
  return empty.length > 0 ? [result("gateway", "gateway-proof", "read gateways", empty)] : out;
}

// ----------------------------------------------------------- metadata status

export async function runMetadataStatusCanary(
  opts: RunOptions = {},
): Promise<CanaryResult[]> {
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const now = opts.nowMs ?? Date.now;
  const route = routeById("metadataStatus");
  if (route == null) {
    return [
      result("metadata-status", "metadata-status", "route registry", [
        {
          canary: "metadata-status",
          check: "metadata-status",
          subject: "route registry",
          expected: "route metadataStatus in the Ponder route registry",
          observed: "route missing",
        },
      ]),
    ];
  }
  const url = `${PUBLIC_PONDER_ORIGIN}${route.path}`;
  let observation: MetadataStatusObservation;
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      observation = { kind: "unavailable", detail: `HTTP ${res.status}` };
    } else {
      const body = (await res.json()) as Record<string, unknown>;
      const last = body.lastPassCompletedAt;
      const pending = body.pendingUriCount;
      observation =
        (last === null || typeof last === "string") && typeof pending === "number"
          ? { kind: "status", lastPassCompletedAt: last, pendingUriCount: pending }
          : { kind: "protocol", detail: "lastPassCompletedAt / pendingUriCount missing or mistyped" };
    }
  } catch (err) {
    observation = { kind: "unavailable", detail: messageOf(err) };
  }
  return [
    result(
      "metadata-status",
      "metadata-status",
      url,
      verdictMetadataStatus({
        subject: url,
        observation,
        nowMs: now(),
        staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
      }),
    ),
  ];
}

// ------------------------------------------------------------------ vincent

export async function runVincentCanary(): Promise<CanaryResult[]> {
  let observation: VincentObservation;
  try {
    const decode = await createVincentDecoder();
    const decoded = await decode(VINCENT_CANARY_VIN);
    observation = {
      kind: "decoded",
      valid: (decoded as { valid?: boolean }).valid === true,
      attributeCount: decoded.attributes.length,
      errors: (decoded as { errors?: { code: string; message: string }[] }).errors ?? [],
    };
  } catch (err) {
    observation = { kind: "threw", message: messageOf(err) };
  }
  return [
    result(
      "vincent",
      "vincent-decode",
      VINCENT_CANARY_VIN,
      verdictVincent({ vin: VINCENT_CANARY_VIN, observation }),
    ),
  ];
}

// ------------------------------------------------------------------- evm rpc

/** Commercial EIP-155 ids with their stacks — the registry owns the VM filter. */
function evmStacks(): { chainId: Eip155ChainId; stack: EvmCommercialActiveStack }[] {
  return commercialEip155Ids().map((chainId) => ({
    chainId,
    stack: requireEvmCommercialActive(chainId),
  }));
}

/** In-repository RPC URLs with the chain id their owner pairs them with. */
export function evmRpcTargets(): { url: string; chainId: number }[] {
  const seen = new Set<string>();
  const out: { url: string; chainId: number }[] = [];
  const add = (url: string, chainId: number): void => {
    const key = `${url}#${chainId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, chainId });
  };
  for (const { chainId } of evmStacks()) {
    add(rpcUrlForChain(chainId), chainId);
  }
  add(SEPOLIA_PUBLIC_RPC, SEPOLIA_CHAIN_ID);
  add(ETHEREUM_SEPOLIA_PUBLIC_RPC, ETHEREUM_SEPOLIA_CHAIN_ID);
  return out;
}

export async function runEvmRpcCanary(): Promise<CanaryResult[]> {
  const targets = evmRpcTargets();
  const out: CanaryResult[] = [
    result(
      "evm-rpc",
      "evm-rpc-registry",
      "registry",
      verdictEvmRpcRegistry({
        targetUrls: targets.map((t) => t.url),
        entries: PROVIDERS,
        match: matchProviderBase,
      }),
    ),
  ];
  const empty = verdictNonEmpty("evm-rpc", "evm-rpc-chain-id", "RPC URLs", targets.length);
  if (empty.length > 0) return [...out, result("evm-rpc", "evm-rpc-chain-id", "RPC URLs", empty)];
  for (const target of targets) {
    let observation: RpcObservation;
    try {
      const client = createPublicClient({
        transport: http(target.url, { timeout: RPC_TIMEOUT_MS, retryCount: 0 }),
      });
      observation = { kind: "chain-id", chainId: await client.getChainId() };
    } catch (err) {
      observation = { kind: "error", message: messageOf(err) };
    }
    out.push(
      result(
        "evm-rpc",
        "evm-rpc-chain-id",
        target.url,
        verdictEvmRpc({ url: target.url, expectedChainId: target.chainId, observation }),
      ),
    );
  }
  return out;
}

// ----------------------------------------------------------------- chainlink

const AGGREGATOR_LATEST_ROUND_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

/** Currency code of the optional fiat feed the registry row carries. */
const EUR_CURRENCY_CODE = "EUR";

async function observeFeed(
  client: ReturnType<typeof getPublicClient>,
  feed: `0x${string}`,
): Promise<FeedObservation> {
  try {
    const round = await client.readContract({
      address: feed,
      abi: AGGREGATOR_LATEST_ROUND_ABI,
      functionName: "latestRoundData",
    });
    return { kind: "round", answer: round[1], updatedAtSec: round[3] };
  } catch (err) {
    return { kind: "error", message: messageOf(err) };
  }
}

export async function runChainlinkCanary(): Promise<CanaryResult[]> {
  const stacks = evmStacks().flatMap(({ chainId, stack }) => {
    const address = commerceModeEvmAddress("fixedPrice", chainId);
    return address == null ? [] : [{ chainId, stack, address }];
  });
  const empty = verdictNonEmpty("chainlink", "chainlink-feed", "EVM stacks with FixedPriceConsignment", stacks.length);
  if (empty.length > 0) {
    return [result("chainlink", "chainlink-feed", "EVM stacks with FixedPriceConsignment", empty)];
  }
  const out: CanaryResult[] = [];
  for (const { chainId, stack, address } of stacks) {
    const client = getPublicClient(chainId);
    const label = `${stack.namespace}`;
    try {
      const block = await client.getBlock({ blockTag: "latest" });
      const nowSec = block.timestamp;
      const [nativeFeed, nativeTolerance, usdcConfig] = await Promise.all([
        client.readContract({ address, abi: FixedPriceConsignmentAbi, functionName: "nativeUsdFeed" }),
        client.readContract({ address, abi: FixedPriceConsignmentAbi, functionName: "nativeUsdStalenessTolerance" }),
        client.readContract({ address, abi: FixedPriceConsignmentAbi, functionName: "paymentTokens", args: [stack.usdc] }),
      ]);
      out.push(
        result("chainlink", "chainlink-feed", `${label}/native`, verdictChainlinkFeed({
          subject: `${label}/native`,
          feed: nativeFeed,
          toleranceSeconds: Number(nativeTolerance),
          nowSec,
          observation: await observeFeed(client, nativeFeed),
        })),
      );
      const [usdcFeed, , , usdcTolerance] = usdcConfig;
      if (usdcFeed.toLowerCase() !== zeroAddress) {
        out.push(
          result("chainlink", "chainlink-feed", `${label}/usdc`, verdictChainlinkFeed({
            subject: `${label}/usdc`,
            feed: usdcFeed,
            toleranceSeconds: Number(usdcTolerance),
            nowSec,
            observation: await observeFeed(client, usdcFeed),
          })),
        );
      }
      {
        const [eurFeed, eurTolerance] = await client.readContract({
          address,
          abi: FixedPriceConsignmentAbi,
          functionName: "currencyFeeds",
          args: [stringToHex(EUR_CURRENCY_CODE, { size: 32 })],
        });
        if (eurFeed.toLowerCase() !== zeroAddress) {
          out.push(
            result("chainlink", "chainlink-feed", `${label}/eur`, verdictChainlinkFeed({
              subject: `${label}/eur`,
              feed: eurFeed,
              toleranceSeconds: Number(eurTolerance),
              nowSec,
              observation: await observeFeed(client, eurFeed),
            })),
          );
        }
      }
    } catch (err) {
      out.push(
        result("chainlink", "chainlink-config", label, verdictChainlinkRead({ subject: label, message: messageOf(err) })),
      );
    }
  }
  return out;
}

// ------------------------------------------------- photon, rates, icons, map

export async function runPhotonCanary(): Promise<CanaryResult[]> {
  let observation: PhotonObservation;
  try {
    const places = await createPhotonPlaceDirectory().suggest({ q: PHOTON_CANARY_QUERY, limit: 3 });
    observation = { kind: "places", count: places.length };
  } catch (err) {
    observation = { kind: "threw", message: messageOf(err) };
  }
  return [
    result("photon", "photon-suggest", PHOTON_CANARY_QUERY, verdictPhoton({ query: PHOTON_CANARY_QUERY, observation })),
  ];
}

export async function runCoinGeckoCanary(): Promise<CanaryResult[]> {
  const rates = await fetchCoinGeckoRates();
  return [
    result(
      "coingecko",
      "coingecko-rates",
      "fetchCoinGeckoRates",
      verdictCoinGecko({
        rates: rates as unknown as Record<string, bigint | null>,
        required: COINGECKO_REQUIRED_RATES,
      }),
    ),
  ];
}

async function probeHttp(url: string, fetchImpl: CanaryFetch): Promise<HttpProbeObservation> {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { "user-agent": CANARY_USER_AGENT },
      signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
    });
    await res.arrayBuffer();
    return { kind: "response", status: res.status, contentType: res.headers.get("content-type") };
  } catch (err) {
    return { kind: "error", message: messageOf(err) };
  }
}

export async function runChainIconCanary(opts: RunOptions = {}): Promise<CanaryResult[]> {
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const urls = Object.values(COMMERCIAL_ACTIVE)
    .map((s) => networkIconUrl(s))
    .filter((u): u is string => u != null);
  const empty = verdictNonEmpty("chain-icons", "chain-icon", "network icons", urls.length);
  if (empty.length > 0) return [result("chain-icons", "chain-icon", "network icons", empty)];
  const out: CanaryResult[] = [];
  for (const url of urls) {
    out.push(
      result("chain-icons", "chain-icon", url, verdictHttpProbe({
        canary: "chain-icons",
        check: "chain-icon",
        subject: url,
        contentTypePrefix: "image/",
        observation: await probeHttp(url, fetchImpl),
      })),
    );
  }
  return out;
}

export async function runOsmCanary(opts: RunOptions = {}): Promise<CanaryResult[]> {
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const url = buildOsmEmbedUrl(0, 0);
  return [
    result("osm", "osm-embed", url, verdictHttpProbe({
      canary: "osm",
      check: "osm-embed",
      subject: url,
      contentTypePrefix: "text/html",
      observation: await probeHttp(url, fetchImpl),
    })),
  ];
}

// ---------------------------------------------------------------------- all

/** Every canary that needs only `lib/`. Script-owned canaries are added by the CLI. */
export async function runProviderCanaries(opts: RunOptions = {}): Promise<CanaryResult[]> {
  const groups = await Promise.all([
    safely("turbo-payment", "turbo", "storage services", () => runTurboCanaries(opts)),
    safely("gateway", "gateway-proof", "read gateways", () => runGatewayCanaries(opts)),
    safely("metadata-status", "metadata-status", "public indexer", () => runMetadataStatusCanary(opts)),
    safely("vincent", "vincent-decode", VINCENT_CANARY_VIN, () => runVincentCanary()),
    safely("evm-rpc", "evm-rpc-chain-id", "RPC URLs", () => runEvmRpcCanary()),
    safely("chainlink", "chainlink-feed", "feeds", () => runChainlinkCanary()),
    safely("photon", "photon-suggest", PHOTON_CANARY_QUERY, () => runPhotonCanary()),
    safely("coingecko", "coingecko-rates", "fetchCoinGeckoRates", () => runCoinGeckoCanary()),
    safely("chain-icons", "chain-icon", "network icons", () => runChainIconCanary(opts)),
    safely("osm", "osm-embed", "embed", () => runOsmCanary(opts)),
  ]);
  return groups.flat();
}
