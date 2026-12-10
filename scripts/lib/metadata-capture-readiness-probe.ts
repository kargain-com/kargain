/**
 * Sole owner of the metadata-capture deploy readiness probe.
 * Success = GET /ready answered with HTTP 200.
 */
import {
  assertMetadataCaptureReadyServedFacts,
  type MetadataCaptureReadyPayload,
} from "../../lib/metadata-capture/http-server.js";

export const METADATA_CAPTURE_READY_DEFAULT_URL =
  "http://127.0.0.1:42101/ready";
export const METADATA_CAPTURE_READY_TIMEOUT_MS = 90_000;
export const METADATA_CAPTURE_READY_INTERVAL_MS = 2_000;

export type MetadataCaptureReadyProbeResult =
  | { ok: true; status: number; url: string; elapsedMs: number }
  | {
      ok: false;
      url: string;
      timeoutMs: number;
      elapsedMs: number;
      lastHttpStatus: number | null;
      payloadStatus: MetadataCaptureReadyPayload["status"] | null;
      payloadMalformed: string | null;
    };

export function metadataCaptureDidNotBecomeReadyMessage(
  result: Extract<MetadataCaptureReadyProbeResult, { ok: false }>,
): string {
  if (result.payloadMalformed != null) {
    return (
      `metadata_capture_did_not_become_ready: ${result.payloadMalformed} ` +
      `http_status=${result.lastHttpStatus} within ${result.timeoutMs}ms`
    );
  }
  if (result.payloadStatus != null) {
    return (
      `metadata_capture_did_not_become_ready: payload_status=${result.payloadStatus} ` +
      `http_status=${result.lastHttpStatus} within ${result.timeoutMs}ms`
    );
  }
  return (
    `metadata_capture_did_not_become_ready: GET ${result.url} did not answer within ${result.timeoutMs}ms`
  );
}

export type MetadataCaptureReadyProbeDeps = {
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

type ParseReadyResult =
  | { ok: true; payload: MetadataCaptureReadyPayload }
  | { ok: false; reason: string };

export function parseMetadataCaptureReadyPayload(
  body: string,
): ParseReadyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: "payload_malformed: invalid_json" };
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "payload_malformed: not_object" };
  }
  const rec = parsed as Record<string, unknown>;
  try {
    assertMetadataCaptureReadyServedFacts(rec);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `payload_malformed: ${msg}` };
  }
  if (rec.status !== "ready" && rec.status !== "not_ready") {
    return { ok: false, reason: "payload_malformed: status" };
  }
  if (typeof rec.schemaApplied !== "boolean") {
    return { ok: false, reason: "payload_malformed: schemaApplied" };
  }
  if (
    !(
      rec.lastPassCompletedAt === null ||
      typeof rec.lastPassCompletedAt === "string"
    )
  ) {
    return { ok: false, reason: "payload_malformed: lastPassCompletedAt" };
  }
  if (
    typeof rec.pendingUriCount !== "number" ||
    !Number.isFinite(rec.pendingUriCount)
  ) {
    return { ok: false, reason: "payload_malformed: pendingUriCount" };
  }
  return {
    ok: true,
    payload: {
      status: rec.status,
      schemaApplied: rec.schemaApplied,
      lastPassCompletedAt: rec.lastPassCompletedAt,
      pendingUriCount: rec.pendingUriCount,
    },
  };
}

export async function waitForMetadataCaptureReady(
  opts?: {
    url?: string;
    timeoutMs?: number;
    intervalMs?: number;
  } & MetadataCaptureReadyProbeDeps,
): Promise<MetadataCaptureReadyProbeResult> {
  const url = opts?.url ?? METADATA_CAPTURE_READY_DEFAULT_URL;
  const timeoutMs = opts?.timeoutMs ?? METADATA_CAPTURE_READY_TIMEOUT_MS;
  const intervalMs = opts?.intervalMs ?? METADATA_CAPTURE_READY_INTERVAL_MS;
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const sleep =
    opts?.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts?.now ?? Date.now;

  const started = now();
  let lastHttpStatus: number | null = null;
  let payloadStatus: MetadataCaptureReadyPayload["status"] | null = null;
  let payloadMalformed: string | null = null;

  while (now() - started < timeoutMs) {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(5_000) });
      lastHttpStatus = res.status;
      const body = await res.text();
      const parsed = parseMetadataCaptureReadyPayload(body);
      if (!parsed.ok) {
        payloadMalformed = parsed.reason;
        payloadStatus = null;
      } else {
        payloadMalformed = null;
        payloadStatus = parsed.payload.status;
        if (res.status === 200 && parsed.payload.status === "ready") {
          return {
            ok: true,
            status: res.status,
            url,
            elapsedMs: now() - started,
          };
        }
      }
    } catch {
      /* keep polling */
    }
    await sleep(intervalMs);
  }

  return {
    ok: false,
    url,
    timeoutMs,
    elapsedMs: now() - started,
    lastHttpStatus,
    payloadStatus,
    payloadMalformed,
  };
}
