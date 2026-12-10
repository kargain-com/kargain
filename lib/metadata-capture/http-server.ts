/**
 * /live, /ready, and /metadata-status for the metadata-capture process.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const METADATA_CAPTURE_PORT = 42101;

export type MetadataCaptureReadySnapshot = {
  ready: boolean;
  schemaApplied: boolean;
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
};

export const METADATA_CAPTURE_READY_SERVED_FACTS = [
  "status",
  "schemaApplied",
  "lastPassCompletedAt",
  "pendingUriCount",
] as const;

export type MetadataCaptureReadyPayload = {
  status: "ready" | "not_ready";
  schemaApplied: boolean;
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
};

export type MetadataStatusPayload = {
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
};

export function buildMetadataCaptureReadyPayload(
  snap: MetadataCaptureReadySnapshot,
): MetadataCaptureReadyPayload {
  return {
    status: snap.ready ? "ready" : "not_ready",
    schemaApplied: snap.schemaApplied,
    lastPassCompletedAt: snap.lastPassCompletedAt,
    pendingUriCount: snap.pendingUriCount,
  };
}

export function buildMetadataStatusPayload(
  snap: Pick<
    MetadataCaptureReadySnapshot,
    "lastPassCompletedAt" | "pendingUriCount"
  >,
): MetadataStatusPayload {
  return {
    lastPassCompletedAt: snap.lastPassCompletedAt,
    pendingUriCount: snap.pendingUriCount,
  };
}

export function assertMetadataCaptureReadyServedFacts(
  body: Record<string, unknown>,
): void {
  const served = Object.keys(body).sort();
  const expected: string[] = [...METADATA_CAPTURE_READY_SERVED_FACTS].sort();
  const missing = expected.filter((k) => !served.includes(k));
  const extra = served.filter((k) => !expected.includes(k));
  if (missing.length > 0) {
    throw new Error(
      `metadata_capture_ready_declared_fact_missing: ${missing.join(",")}`,
    );
  }
  if (extra.length > 0) {
    throw new Error(
      `metadata_capture_ready_undeclared_fact_served: ${extra.join(",")}`,
    );
  }
}

export function createMetadataCaptureHttpServer(args: {
  port?: number;
  getSnapshot: () => MetadataCaptureReadySnapshot | Promise<MetadataCaptureReadySnapshot>;
}): { close: () => Promise<void>; whenListening: Promise<number> } {
  const port = args.port ?? METADATA_CAPTURE_PORT;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = req.url?.split("?")[0] ?? "";
      if (url === "/live") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "live" }));
        return;
      }
      if (url === "/ready") {
        const snap = await args.getSnapshot();
        const payload = buildMetadataCaptureReadyPayload(snap);
        assertMetadataCaptureReadyServedFacts(payload);
        const code = snap.ready ? 200 : 503;
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url === "/metadata-status") {
        const snap = await args.getSnapshot();
        const payload = buildMetadataStatusPayload(snap);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404);
      res.end();
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });

  const whenListening = new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      const address = server.address();
      const boundPort =
        typeof address === "object" && address != null ? address.port : port;
      resolve(boundPort);
    });
  });

  return {
    whenListening,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
