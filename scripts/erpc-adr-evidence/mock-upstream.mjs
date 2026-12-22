#!/usr/bin/env node
/**
 * Recorded-behaviour mock upstreams for ADR 0022 / ADR 0023 Docker evidence.
 * KIND: history | head_refuse | head_empty | rate_limited | archive |
 *       archive_latest_cut
 */
import { createServer } from "node:http";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KIND = process.argv[2] || "history";
const PORT = Number(process.env.PORT || "18545");
const FLOOR = Number(process.env.HEAD_FLOOR || "59500000");
const START = 46_119_704;
const ARCHIVE_CUT = Number(process.env.ARCHIVE_CUT || "59501000");
const ARCHIVE_MISSING_BLOCK = Number(
  process.env.ARCHIVE_MISSING_BLOCK || "46119705",
);
const ARCHIVE_KINDS = new Set(["archive", "archive_latest_cut"]);
const ARCHIVE_REFUSAL = "requested data is not available";
const START_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LOG = process.env.HIT_LOG || "/tmp/erpc-hits.jsonl";

const FIX_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../test/fixtures/providers",
);

function load(name) {
  return JSON.parse(readFileSync(join(FIX_DIR, name), "utf8"));
}

const FIX = {
  chainId: load("erpc-eth-chain-id-84532.json"),
  block: load("erpc-get-block-start-84532.json"),
  blockNull: load("erpc-get-block-null.json"),
  logs: load("erpc-get-logs-empty.json"),
  rate: load("erpc-rate-limited.json"),
};

/** In-memory counters (hit-log bind mounts are unreliable on Desktop shares). */
const counters = {
  latest: 0,
  finalized: 0,
  fullTxTip: 0,
  bytes: 0,
  pollerRefused: 0,
  latestServed: 0,
  numberedAboveCut: 0,
  resetAt: Date.now(),
};

function resetCounters() {
  counters.latest = 0;
  counters.finalized = 0;
  counters.fullTxTip = 0;
  counters.bytes = 0;
  counters.pollerRefused = 0;
  counters.latestServed = 0;
  counters.numberedAboveCut = 0;
  counters.resetAt = Date.now();
}

/** Distinctive log so empty-for-missing can be detected against history. */
const HISTORY_MARKER_LOG = {
  address: "0x00000000000000000000000000000000000000aa",
  topics: [
    "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  ],
  data: "0x",
  blockNumber: `0x${START.toString(16)}`,
  transactionHash:
    "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  logIndex: "0x0",
};

function hexToNum(h) {
  if (typeof h !== "string") return NaN;
  if (h === "latest" || h === "finalized" || h === "safe" || h === "pending") {
    return FLOOR + 1_000_000;
  }
  return Number.parseInt(h, 16);
}

function archiveRefuse(id) {
  return reply(id, {
    jsonrpc: "2.0",
    error: { code: -32000, message: ARCHIVE_REFUSAL },
  });
}

function archiveBlockPayload(n, fullTx) {
  const payload = blockPayload(n);
  if (fullTx === true && n === START) {
    payload.result = {
      ...payload.result,
      transactions: [
        {
          hash: HISTORY_MARKER_LOG.transactionHash,
          blockNumber: `0x${n.toString(16)}`,
        },
      ],
    };
  }
  return payload;
}

function handleArchive(body) {
  const method = body?.method;
  const id = body?.id ?? 1;
  const params = body?.params ?? [];

  if (method === "eth_chainId") return reply(id, FIX.chainId);
  if (method === "eth_syncing") {
    return reply(id, { jsonrpc: "2.0", result: false });
  }

  if (method === "eth_getBlockByNumber") {
    const tag = params[0];
    if (tag === "latest" || tag === "finalized") {
      if (KIND === "archive_latest_cut" && tag === "latest") {
        counters.latestServed += 1;
        return reply(id, archiveBlockPayload(ARCHIVE_CUT, params[1] === true));
      }
      counters.pollerRefused += 1;
      return archiveRefuse(id);
    }
    const n = hexToNum(tag);
    if (typeof n === "number" && n > ARCHIVE_CUT) {
      counters.numberedAboveCut += 1;
    }
    if (n === ARCHIVE_MISSING_BLOCK || !(n <= ARCHIVE_CUT) || n < 0) {
      return archiveRefuse(id);
    }
    return reply(id, archiveBlockPayload(n, params[1] === true));
  }

  if (method === "eth_getLogs") {
    const from = hexToNum(params[0]?.fromBlock);
    const to = hexToNum(params[0]?.toBlock);
    if (!(from <= ARCHIVE_CUT) || !(to <= ARCHIVE_CUT) || from < 0 || to < 0) {
      return archiveRefuse(id);
    }
    if (from <= START && START <= to && START !== ARCHIVE_MISSING_BLOCK) {
      return reply(id, {
        jsonrpc: "2.0",
        result: [HISTORY_MARKER_LOG],
      });
    }
    return reply(id, { jsonrpc: "2.0", result: [] });
  }

  return archiveRefuse(id);
}

function record(body, responseBytes) {
  mkdirSync(dirname(LOG), { recursive: true });
  const method = body?.method ?? "?";
  const params = body?.params ?? [];
  let from;
  let to;
  let block;
  let hash;
  let fullTx;
  let blockRef;
  if (method === "eth_getBlockByNumber") {
    blockRef = params[0];
    block = hexToNum(params[0]);
    fullTx = params[1] === true;
    if (blockRef === "latest") counters.latest += 1;
    if (blockRef === "finalized") counters.finalized += 1;
    if (fullTx === true && typeof block === "number" && block >= FLOOR) {
      counters.fullTxTip += 1;
    }
  }
  counters.bytes += responseBytes;
  if (method === "eth_getBlockByHash") hash = params[0];
  if (method === "eth_getLogs" && params[0] && typeof params[0] === "object") {
    from = hexToNum(params[0].fromBlock);
    to = hexToNum(params[0].toBlock);
  }
  appendFileSync(
    LOG,
    `${JSON.stringify({
      kind: KIND,
      method,
      block,
      blockRef,
      fullTx,
      from,
      to,
      hash,
      bytes: responseBytes,
      at: Date.now(),
    })}\n`,
  );
}

function reply(id, payload) {
  return JSON.stringify({ ...payload, id: id ?? 1 });
}

function blockHash(n) {
  if (n === START) return START_HASH;
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function blockPayload(n) {
  return {
    ...FIX.block,
    result: {
      ...FIX.block.result,
      number: `0x${n.toString(16)}`,
      hash: blockHash(n),
    },
  };
}

function handle(body) {
  const method = body?.method;
  const id = body?.id ?? 1;
  const params = body?.params ?? [];

  if (ARCHIVE_KINDS.has(KIND)) return handleArchive(body);

  if (KIND === "rate_limited") return reply(id, FIX.rate);

  if (method === "eth_chainId") return reply(id, FIX.chainId);

  if (method === "eth_blockNumber") {
    return reply(id, {
      jsonrpc: "2.0",
      result: `0x${(FLOOR + 1_000_000).toString(16)}`,
    });
  }

  if (method === "eth_syncing") {
    return reply(id, { jsonrpc: "2.0", result: false });
  }

  if (method === "eth_getBlockByHash") {
    const hash = params[0];
    if (KIND === "history") {
      if (hash === START_HASH) return reply(id, blockPayload(START));
      return reply(id, FIX.blockNull);
    }
    // head_refuse / head_empty: explicit refusal for the known start hash
    return reply(id, {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `pruned history unavailable: earliest available ${FLOOR}`,
      },
    });
  }

  if (method === "eth_getBlockByNumber") {
    const n = hexToNum(params[0]);
    if (KIND === "history") return reply(id, blockPayload(n));
    if (n < FLOOR) {
      if (KIND === "head_empty") return reply(id, FIX.blockNull);
      return reply(id, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: `pruned history unavailable: earliest available ${FLOOR}`,
        },
      });
    }
    return reply(id, blockPayload(n));
  }

  if (method === "eth_getLogs") {
    const from = hexToNum(params[0]?.fromBlock);
    if (KIND === "history") {
      if (from < FLOOR) {
        return reply(id, {
          jsonrpc: "2.0",
          result: [HISTORY_MARKER_LOG],
        });
      }
      return reply(id, FIX.logs);
    }
    if (from < FLOOR) {
      if (KIND === "head_empty") return reply(id, FIX.logs); // empty — silent skip
      return reply(id, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: `pruned history unavailable: earliest available ${FLOOR}`,
        },
      });
    }
    return reply(id, FIX.logs);
  }

  return reply(id, {
    jsonrpc: "2.0",
    error: { code: -32601, message: `unsupported ${method}` },
  });
}

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/counters") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ kind: KIND, ...counters }));
    return;
  }
  if (req.method === "POST" && req.url === "/reset") {
    resetCounters();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, kind: KIND, resetAt: counters.resetAt }));
    return;
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      body = {};
    }
    const out = handle(body);
    record(body, Buffer.byteLength(out, "utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(out);
  });
}).listen(PORT, "0.0.0.0", () => {
  process.stderr.write(`mock-upstream kind=${KIND} port=${PORT}\n`);
});
