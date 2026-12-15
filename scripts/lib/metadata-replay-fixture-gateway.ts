/**
 * Loopback HTTP gateway for the metadata-capture replay harness.
 * Serves `GET /{id}` bodies the replay harness fixture gateway serves
 * (`{gateway}/{id}`, not `/raw`).
 *
 * Usage:
 *   node --import tsx scripts/lib/metadata-replay-fixture-gateway.ts \
 *     --port 0 --map /tmp/replay-gateway-map.json
 *
 * Map JSON: { "<43-char-id>": "<absolute path to body file>", ... }
 * Prints `GATEWAY_PORT=<n>` on stdout when listening; exits on SIGTERM/SIGINT.
 */

import { createServer } from "node:http";
import { readFileSync } from "node:fs";

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  return process.argv[i + 1] ?? null;
}

const portRaw = argValue("--port") ?? "0";
const mapPath = argValue("--map");
if (mapPath == null) {
  console.error("metadata-replay-fixture-gateway: --map <path> required");
  process.exit(2);
}

const map = JSON.parse(readFileSync(mapPath, "utf8")) as Record<string, string>;
const bodies = new Map<string, Buffer>();
for (const [id, path] of Object.entries(map)) {
  bodies.set(id, readFileSync(path));
}

const port = Number(portRaw);
if (!Number.isInteger(port) || port < 0) {
  console.error(`metadata-replay-fixture-gateway: bad --port ${portRaw}`);
  process.exit(2);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const id = url.pathname.replace(/^\//, "");
  const body = bodies.get(id);
  if (body == null) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": body.byteLength,
  });
  res.end(body);
});

server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  if (addr == null || typeof addr === "string") {
    console.error("metadata-replay-fixture-gateway: no TCP address");
    process.exit(1);
  }
  console.log(`GATEWAY_PORT=${addr.port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
