/**
 * Live gateway transport for capture: `/raw/{id}` bytes and GraphQL header
 * (ADR 0020 §c). Redirects only over https to the same host or its subdomains.
 */

import { readBodyBytesWithCap } from "@/lib/http/read-body-with-cap";
import type { SignatureHeader } from "@/lib/metadata-capture/signature-header";
import {
  createWallClock,
  type CaptureFetchResult,
  type CaptureWorld,
} from "@/lib/metadata-capture/world";
import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

export const METADATA_CAPTURE_TIMEOUT_MS = 5_000;
export const METADATA_CAPTURE_MAX_REDIRECTS = 8;

const GRAPHQL_QUERY = `query MetadataItem($id: ID!) {
  transaction(id: $id) {
    id
    signature
    signatureType
    anchor
    recipient
    tags { name value }
    owner { key }
    data { size }
  }
}`;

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
): Promise<Response> {
  let url = startUrl;
  const startHost = new URL(startUrl).hostname;
  for (let i = 0; i <= METADATA_CAPTURE_MAX_REDIRECTS; i++) {
    const res = await fetch(url, { ...init, redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (location == null || location === "") {
      return res;
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new Error(`metadata_capture_bad_redirect: ${location}`);
    }
    if (next.protocol !== "https:") {
      throw new Error(`metadata_capture_redirect_not_https: ${next.href}`);
    }
    if (!hostAllowed(startHost, next.hostname)) {
      throw new Error(`metadata_capture_redirect_host: ${next.href}`);
    }
    url = next.href;
  }
  throw new Error("metadata_capture_too_many_redirects");
}

function parseSignatureHeader(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string") return null;
  if (typeof o.signature !== "string") return null;
  if (typeof o.signatureType !== "number") return null;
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
  if (o.data == null || typeof o.data !== "object" || Array.isArray(o.data)) {
    return null;
  }
  const size = (o.data as { size?: unknown }).size;
  if (typeof size !== "number") return null;
  return {
    id: o.id,
    signature: o.signature,
    signatureType: o.signatureType,
    anchor: typeof o.anchor === "string" ? o.anchor : null,
    recipient: o.recipient,
    tags,
    owner: { key: ownerKey },
    data: { size },
  };
}

export async function httpFetchRaw(
  gatewayBase: string,
  id: string,
  opts: { maxBytes: number; timeoutMs: number },
): Promise<CaptureFetchResult> {
  const base = normalizeBase(gatewayBase);
  const url = `${base}/raw/${id}`;
  try {
    const res = await fetchWithRedirectPolicy(url, {
      method: "GET",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const bytes = await readBodyBytesWithCap(res, opts.maxBytes);
    if (bytes == null) return { kind: "none", reason: "oversized" };
    return { kind: "raw", bytes };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("timeout") || msg.includes("Timeout")) {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

export async function httpFetchHeader(
  gatewayBase: string,
  id: string,
  opts: { timeoutMs: number },
): Promise<CaptureFetchResult> {
  const base = normalizeBase(gatewayBase);
  const url = `${base}/graphql`;
  try {
    const res = await fetchWithRedirectPolicy(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: GRAPHQL_QUERY,
        variables: { id },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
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
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("timeout") || msg.includes("Timeout")) {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

/**
 * Build a capture world for one pass over the given namespaces' gateway unions.
 * Gateways come only from storage rows (ADR 0020 §c) — never the env override.
 */
export function createHttpCaptureWorld(
  namespaces: readonly number[],
): CaptureWorld {
  const bases = new Set<string>();
  for (const ns of namespaces) {
    for (const g of captureReadGatewaysForNamespace(ns)) {
      bases.add(normalizeBase(g));
    }
  }
  const gateways = [...bases].map((base) => ({ base }));
  const maxBytes = METADATA_DOCUMENT_MAX_BYTES;
  const timeoutMs = METADATA_CAPTURE_TIMEOUT_MS;
  return {
    gateways,
    clock: createWallClock(),
    maxBytes,
    timeoutMs,
    fetchHeader: (base, id) => httpFetchHeader(base, id, { timeoutMs }),
    fetchRaw: (base, id) => httpFetchRaw(base, id, { maxBytes, timeoutMs }),
  };
}
