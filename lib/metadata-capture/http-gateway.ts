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
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("timeout") || msg.includes("Timeout")) {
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
