/**
 * Loopback gateway for local metadata-capture Docker evidence.
 * Serves `GET /raw/{id}` and `POST /graphql` for harness passport fixtures
 * (same shape the product capture world fetches).
 *
 * Usage:
 *   node --import tsx scripts/lib/metadata-capture-fixture-gateway.ts --port 18787
 */

import { createServer } from "node:http";

import { readHarnessPassport } from "../../test/fixtures/ar-gateway-metadata/index.ts";

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  return process.argv[i + 1] ?? null;
}

const portRaw = argValue("--port") ?? "18787";
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 0) {
  console.error(`metadata-capture-fixture-gateway: bad --port ${portRaw}`);
  process.exit(2);
}

const type3 = readHarnessPassport("type3");
const missing = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const byId = new Map<
  string,
  { raw: Buffer; header: Record<string, unknown> }
>([
  [
    type3.id,
    {
      raw: Buffer.from(type3.payload),
      header: type3.header.body.data!.transaction as Record<string, unknown>,
    },
  ],
]);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname.startsWith("/raw/")) {
    const id = url.pathname.slice("/raw/".length);
    if (id === missing) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const entry = byId.get(id);
    if (entry == null) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": entry.raw.byteLength,
    });
    res.end(entry.raw);
    return;
  }
  if (req.method === "POST" && url.pathname === "/graphql") {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      let id: string | null = null;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          variables?: { id?: string };
        };
        id = body.variables?.id ?? null;
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (id == null || id === missing) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { transaction: null } }));
        return;
      }
      const entry = byId.get(id);
      if (entry == null) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { transaction: null } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { transaction: entry.header } }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, "0.0.0.0", () => {
  console.log(`GATEWAY_PORT=${port}`);
  console.log(`GATEWAY_TYPE3_ID=${type3.id}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
