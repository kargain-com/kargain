/**
 * Live gateway transport for capture: `/raw/{id}` bytes and GraphQL header
 * (ADR 0020 §c). Redirects only over https to the same host or its subdomains.
 * Fetch is injectable so tests run the product parser, redirect policy and body
 * limit against recorded HTTP answers.
 */

import { readBodyBytesWithCap } from "@/lib/http/read-body-with-cap";
import type { SignatureHeader } from "@/lib/metadata-capture/signature-header";
import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import {
  createWallClock,
  type CaptureFetch,
  type CaptureWorld,
} from "@/lib/metadata-capture/world";
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

export const METADATA_CAPTURE_TIMEOUT_MS = 5_000;
export const METADATA_CAPTURE_MAX_REDIRECTS = 8;

/** ADR §c header fields only — no signatureType, no data.size. */
export const GRAPHQL_QUERY = `query MetadataItem($id: ID!) {
  transaction(id: $id) {
    id
    signature
    anchor
    recipient
    tags { name value }
    owner { key }
  }
}`;

/**
 * Recent items matching a tag filter. Ids only: the header and bytes of a
 * found item are fetched and proven through the capture transport.
 *
 * No `sort: HEIGHT_DESC`: sandbox Turbo items are never posted to Arweave, so
 * they have no block height; height order is the wrong notion of "newest" for
 * the ephemeral row and can miss them. The gateway's default order is used.
 */
export const PRODUCT_ITEM_DISCOVERY_QUERY = `query ProductItems($first: Int!, $tags: [TagFilter!]) {
  transactions(first: $first, tags: $tags) {
    edges { node { id } }
  }
}`;

export type CaptureRawResult =
  | { kind: "raw"; bytes: Uint8Array }
  | { kind: "none"; reason: string };

export type CaptureHeaderResult =
  | { kind: "header"; header: SignatureHeader }
  | { kind: "none"; reason: string };

export type RedirectRefusalKind =
  | "bad_redirect"
  | "redirect_not_https"
  | "redirect_host"
  | "too_many_redirects";

export class MetadataCaptureRedirectError extends Error {
  readonly kind: RedirectRefusalKind;

  constructor(kind: RedirectRefusalKind, detail: string) {
    super(`metadata_capture_${kind}: ${detail}`);
    this.name = "MetadataCaptureRedirectError";
    this.kind = kind;
  }
}

function normalizeBase(base: string): string {
  return base.replace(/\/$/, "");
}

function hostAllowed(startHost: string, nextHost: string): boolean {
  return nextHost === startHost || nextHost.endsWith(`.${startHost}`);
}

/**
 * Follow https redirects only to the same host or its subdomains (ADR §c).
 */
export async function fetchWithRedirectPolicy(
  startUrl: string,
  init: RequestInit,
  fetchImpl: CaptureFetch,
): Promise<Response> {
  let url = startUrl;
  const startHost = new URL(startUrl).hostname;
  for (let i = 0; i <= METADATA_CAPTURE_MAX_REDIRECTS; i++) {
    const res = await fetchImpl(url, { ...init, redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (location == null || location === "") {
      return res;
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new MetadataCaptureRedirectError("bad_redirect", location);
    }
    if (next.protocol !== "https:") {
      throw new MetadataCaptureRedirectError("redirect_not_https", next.href);
    }
    if (!hostAllowed(startHost, next.hostname)) {
      throw new MetadataCaptureRedirectError("redirect_host", next.href);
    }
    url = next.href;
  }
  throw new MetadataCaptureRedirectError(
    "too_many_redirects",
    startUrl,
  );
}

/**
 * Parse a GraphQL transaction into the ADR header. Signature type is not read
 * from GraphQL — lengths of owner and signature decide it at proof time.
 */
export function parseSignatureHeader(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string") return null;
  if (typeof o.signature !== "string") return null;
  if (o.anchor != null && typeof o.anchor !== "string") return null;
  if (typeof o.recipient !== "string") return null;
  if (o.owner == null || typeof o.owner !== "object" || Array.isArray(o.owner)) {
    return null;
  }
  const ownerKey = (o.owner as { key?: unknown }).key;
  if (typeof ownerKey !== "string") return null;
  if (!Array.isArray(o.tags)) return null;
  const tags: Array<{ name: string; value: string }> = [];
  for (const t of o.tags) {
    if (t == null || typeof t !== "object") return null;
    const name = (t as { name?: unknown }).name;
    const value = (t as { value?: unknown }).value;
    if (typeof name !== "string" || typeof value !== "string") return null;
    tags.push({ name, value });
  }
  return {
    id: o.id,
    signature: o.signature,
    anchor: typeof o.anchor === "string" ? o.anchor : null,
    recipient: o.recipient,
    tags,
    owner: { key: ownerKey },
  };
}

function classifyFetchError(err: unknown): string {
  if (err instanceof MetadataCaptureRedirectError) {
    return "redirect_refused";
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return "timeout";
  }
  return "fetch_error";
}

export async function httpFetchRaw(
  gatewayBase: string,
  id: string,
  opts: { maxBytes: number; timeoutMs: number; fetch: CaptureFetch },
): Promise<CaptureRawResult> {
  const base = normalizeBase(gatewayBase);
  const url = `${base}/raw/${id}`;
  try {
    const res = await fetchWithRedirectPolicy(
      url,
      {
        method: "GET",
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
      opts.fetch,
    );
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const bytes = await readBodyBytesWithCap(res, opts.maxBytes);
    if (bytes == null) return { kind: "none", reason: "oversized" };
    return { kind: "raw", bytes };
  } catch (err) {
    return { kind: "none", reason: classifyFetchError(err) };
  }
}

export async function httpFetchHeader(
  gatewayBase: string,
  id: string,
  opts: { timeoutMs: number; fetch: CaptureFetch },
): Promise<CaptureHeaderResult> {
  const base = normalizeBase(gatewayBase);
  const url = `${base}/graphql`;
  try {
    const res = await fetchWithRedirectPolicy(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: GRAPHQL_QUERY,
          variables: { id },
        }),
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
      opts.fetch,
    );
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const json: unknown = await res.json();
    if (json == null || typeof json !== "object") {
      return { kind: "none", reason: "bad_json" };
    }
    const data = (json as { data?: { transaction?: unknown } }).data;
    const header = parseSignatureHeader(data?.transaction ?? null);
    if (header == null) return { kind: "none", reason: "no_header" };
    return { kind: "header", header };
  } catch (err) {
    return { kind: "none", reason: classifyFetchError(err) };
  }
}

export type CaptureDiscoveryResult =
  | { kind: "ids"; ids: string[] }
  /** The gateway answered the query and holds no matching item. */
  | { kind: "empty" }
  /** The query itself failed: transport, status, GraphQL error or shape. */
  | { kind: "none"; reason: string };

/**
 * Parse a `transactions` GraphQL answer into item ids, newest first as the
 * gateway sorted them. `null` when the answer is not a transactions answer.
 */
export function parseDiscoveredItemIds(json: unknown): string[] | null {
  if (json == null || typeof json !== "object" || Array.isArray(json)) {
    return null;
  }
  const o = json as { data?: unknown; errors?: unknown };
  if (Array.isArray(o.errors) && o.errors.length > 0) return null;
  if (o.data == null || typeof o.data !== "object") return null;
  const transactions = (o.data as { transactions?: unknown }).transactions;
  if (transactions == null || typeof transactions !== "object") return null;
  const edges = (transactions as { edges?: unknown }).edges;
  if (!Array.isArray(edges)) return null;
  const ids: string[] = [];
  for (const edge of edges) {
    if (edge == null || typeof edge !== "object") return null;
    const node = (edge as { node?: unknown }).node;
    if (node == null || typeof node !== "object") return null;
    const id = (node as { id?: unknown }).id;
    if (typeof id !== "string" || id === "") return null;
    ids.push(id);
  }
  return ids;
}

/** Newest `first` items carrying every tag in `tags`, through the gateway GraphQL. */
export async function httpDiscoverProductItemIds(
  gatewayBase: string,
  opts: {
    first: number;
    tags: readonly { name: string; value: string }[];
    timeoutMs: number;
    fetch: CaptureFetch;
  },
): Promise<CaptureDiscoveryResult> {
  const base = normalizeBase(gatewayBase);
  const url = `${base}/graphql`;
  try {
    const res = await fetchWithRedirectPolicy(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: PRODUCT_ITEM_DISCOVERY_QUERY,
          variables: {
            first: opts.first,
            tags: opts.tags.map((t) => ({ name: t.name, values: [t.value] })),
          },
        }),
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
      opts.fetch,
    );
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const ids = parseDiscoveredItemIds(await res.json());
    if (ids == null) return { kind: "none", reason: "bad_graphql" };
    return ids.length === 0 ? { kind: "empty" } : { kind: "ids", ids };
  } catch (err) {
    return { kind: "none", reason: classifyFetchError(err) };
  }
}

/**
 * Production capture world. Gateways bound to the storage row per namespace
 * (ADR 0020 §c) — never unioned across pending namespaces.
 */
export function createHttpCaptureWorld(
  fetchImpl: CaptureFetch = globalThis.fetch.bind(globalThis),
): CaptureWorld {
  return {
    clock: createWallClock(),
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    timeoutMs: METADATA_CAPTURE_TIMEOUT_MS,
    fetch: fetchImpl,
    gatewaysForNamespace: captureReadGatewaysForNamespace,
  };
}
