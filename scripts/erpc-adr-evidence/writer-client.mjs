#!/usr/bin/env node
/**
 * ADR 0022 evidence writer: Ponder-shaped JSON-RPC sequences through eRPC
 * against recorded mock upstreams. Exit 0 only when routing invariants hold.
 *
 * Product Ponder still requires https commercial URLs (ponder-env); the
 * implementation issue amends that for the internal eRPC URL. This client is
 * the request-pattern stand-in named in ADR 0022 Consequences.
 */
import { readFileSync, existsSync, writeFileSync } from "node:fs";

const ERPC = process.env.ERPC_URL || "http://127.0.0.1:14000/main/evm/84532";
const HIT_LOG = process.env.HIT_LOG || "/tmp/erpc-hits.jsonl";
const START = 46_119_704;
const FLOOR = 59_000_000;
const HEAD = 60_000_100;

async function rpc(method, params) {
  const res = await fetch(ERPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`non-json from erpc (${res.status}): ${text.slice(0, 200)}`);
  }
  if (body.error) {
    return { ok: false, error: body.error, result: null };
  }
  return { ok: true, result: body.result, error: null };
}

function hits() {
  if (!existsSync(HIT_LOG)) return [];
  return readFileSync(HIT_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function clearHits() {
  writeFileSync(HIT_LOG, "");
}

async function main() {
  clearHits();

  // --- start pattern ---
  const chain = await rpc("eth_chainId", []);
  assert(chain.ok, `eth_chainId failed: ${JSON.stringify(chain.error)}`);
  assert(chain.result === "0x14a34", `chainId mismatch: ${chain.result}`);

  const startBlock = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(
    startBlock.ok && startBlock.result != null,
    `start block failed: ${JSON.stringify(startBlock.error)}`,
  );

  // --- catch-up pieces (explicit split, mirrors eRPC cross-floor behaviour) ---
  const below = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${START.toString(16)}`,
      toBlock: `0x${(START + 99).toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  assert(below.ok, `below-floor eth_getLogs failed: ${JSON.stringify(below.error)}`);

  const above = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${FLOOR.toString(16)}`,
      toBlock: `0x${(FLOOR + 99).toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  assert(above.ok, `above-floor eth_getLogs failed: ${JSON.stringify(above.error)}`);

  // --- realtime / tip ---
  const tip = await rpc("eth_getBlockByNumber", [
    `0x${HEAD.toString(16)}`,
    false,
  ]);
  assert(tip.ok && tip.result != null, `tip block failed: ${JSON.stringify(tip.error)}`);

  // --- fragment entirely below the floor ---
  const frag = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${(FLOOR - 1000).toString(16)}`,
      toBlock: `0x${(FLOOR - 1).toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  assert(frag.ok, `below-floor fragment failed: ${JSON.stringify(frag.error)}`);

  const log = hits().filter(
    (h) =>
      h.method === "eth_getBlockByNumber" ||
      h.method === "eth_getLogs" ||
      h.method === "eth_chainId",
  );

  const headRefuseBelow = log.filter(
    (h) =>
      h.kind === "head_refuse" &&
      ((h.block != null && h.block < FLOOR) ||
        (h.from != null && h.from < FLOOR) ||
        (h.to != null && h.to < FLOOR)),
  );
  const historyBelow = log.filter(
    (h) =>
      h.kind === "history" &&
      ((h.block != null && h.block < FLOOR) ||
        (h.from != null && h.from < FLOOR)),
  );
  const headRefuseAbove = log.filter(
    (h) =>
      h.kind === "head_refuse" &&
      ((h.block != null && h.block >= FLOOR) ||
        (h.from != null && h.from >= FLOOR)),
  );

  assert(
    headRefuseBelow.length === 0,
    `head_refuse saw below-floor traffic: ${JSON.stringify(headRefuseBelow.slice(0, 5))}`,
  );
  assert(
    historyBelow.length >= 1,
    "history upstream received no below-floor traffic",
  );
  assert(
    headRefuseAbove.length >= 1 ||
      log.some((h) => h.kind === "history" && (h.from ?? 0) >= FLOOR),
    "no upstream served above-floor getLogs",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        erpc: ERPC,
        hit_count: log.length,
        by_kind: Object.fromEntries(
          ["history", "head_refuse", "head_null", "rate_limited"].map((k) => [
            k,
            log.filter((h) => h.kind === k).length,
          ]),
        ),
        invariants: {
          start_ok: true,
          below_floor_ok: true,
          above_floor_ok: true,
          tip_ok: true,
          fragment_ok: true,
          head_refuse_below_floor: headRefuseBelow.length,
          history_below_floor: historyBelow.length,
          head_refuse_above_floor: headRefuseAbove.length,
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`writer-client failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
