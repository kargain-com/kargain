#!/usr/bin/env node
/**
 * ADR 0022 evidence writer against pinned eRPC + recorded mocks.
 * Routing assertions use eRPC response headers (x-erpc-upstream), not bind-mount
 * hit logs (unreliable on Docker Desktop file shares).
 *
 * Modes via EVIDENCE_MODE:
 *   design | failover-tip | cache-warm | cache-after-history-stop |
 *   budget-exhaust | poller-idle | plant-low-floor | plant-empty-logs |
 *   plant-cache-disabled-after-history-stop
 */
const ERPC = process.env.ERPC_URL || "http://127.0.0.1:14000/main/evm/84532";
const MODE = process.env.EVIDENCE_MODE || "design";
const START = 46_119_704;
const FLOOR = 59_500_000;
const HEAD = 60_000_100;
const START_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MARKER = "0x00000000000000000000000000000000000000aa";

/**
 * @returns {Promise<{ ok: boolean, result: unknown, error: unknown, upstream: string, upstreams: string, status: number }>}
 */
async function rpc(method, params) {
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(ERPC, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString("utf8").replace(/\0/g, "");
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      lastErr = new Error(
        `non-json from erpc (${res.status}): ${buf.subarray(0, 80).toString("hex")}`,
      );
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    const upstream = res.headers.get("x-erpc-upstream") ?? "";
    const upstreams = res.headers.get("x-erpc-upstreams") ?? "";
    if (body.error) {
      return {
        ok: false,
        error: body.error,
        result: null,
        upstream,
        upstreams,
        status: res.status,
      };
    }
    return {
      ok: true,
      result: body.result,
      error: null,
      upstream,
      upstreams,
      status: res.status,
    };
  }
  throw lastErr ?? new Error("rpc failed");
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function expectRed(cond, msg) {
  if (!cond) throw new Error(`planted defect did not turn red: ${msg}`);
}

async function waitReady(attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await rpc("eth_chainId", []);
      if (r.ok && r.result === "0x14a34") return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("eRPC not ready");
}

function hasMarker(result) {
  return (
    Array.isArray(result) &&
    result.some(
      (l) => typeof l?.address === "string" && l.address.toLowerCase() === MARKER,
    )
  );
}

async function design() {
  await waitReady();

  const chain = await rpc("eth_chainId", []);
  assert(chain.ok, `eth_chainId: ${JSON.stringify(chain.error)}`);

  const startBlock = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(
    startBlock.ok && startBlock.result != null,
    `start block: ${JSON.stringify(startBlock.error)}`,
  );
  assert(
    startBlock.upstream === "history" ||
      startBlock.upstreams.includes("history"),
    `start must come from history (upstream=${startBlock.upstream})`,
  );

  const crossFrom = FLOOR - 50;
  const crossTo = FLOOR + 50;
  const catchup = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${crossFrom.toString(16)}`,
      toBlock: `0x${crossTo.toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  assert(catchup.ok, `unsplit catchup: ${JSON.stringify(catchup.error)}`);
  assert(hasMarker(catchup.result), "catchup must carry history marker log");
  assert(
    catchup.upstream === "history",
    `catchup upstream must be history (got ${catchup.upstream}; ${catchup.upstreams})`,
  );

  // Tip polls with full transactions (writer pattern) — must prefer head.
  await mockReset(18545);
  await mockReset(18546);
  let headTip = 0;
  let historyTip = 0;
  for (let i = 0; i < 10; i++) {
    const tip = await rpc("eth_getBlockByNumber", [
      `0x${(HEAD + i).toString(16)}`,
      true,
    ]);
    assert(tip.ok && tip.result != null, `tip ${i}: ${JSON.stringify(tip.error)}`);
    if (tip.upstream === "head_refuse") headTip += 1;
    if (tip.upstream === "history") historyTip += 1;
  }
  assert(headTip >= 8, `head tip hits expected ≥8, got ${headTip}`);
  assert(historyTip <= 2, `history tip hits expected ≤2, got ${historyTip}`);

  const historyC = await mockCounters(18545);
  const headC = await mockCounters(18546);
  assert(
    Number(historyC.fullTxTip || 0) === 0,
    `history must receive 0 full-tx tip hits while head healthy (got ${historyC.fullTxTip})`,
  );
  assert(
    Number(headC.fullTxTip || 0) >= 8,
    `head must serve full-tx tip hits (got ${headC.fullTxTip})`,
  );
  const historyFullTxHits = Number(historyC.fullTxTip || 0);
  const headFullTxHits = Number(headC.fullTxTip || 0);

  const byHash = await rpc("eth_getBlockByHash", [START_HASH, false]);
  assert(
    byHash.ok && byHash.result != null,
    `by-hash: ${JSON.stringify(byHash.error)}`,
  );
  assert(
    byHash.result.hash === START_HASH ||
      byHash.result.number === `0x${START.toString(16)}`,
    "by-hash result must be the start block",
  );
  assert(
    byHash.upstream === "history" ||
      byHash.upstreams.includes("history=sweep:success"),
    `by-hash must be answered by history (upstream=${byHash.upstream}; ${byHash.upstreams})`,
  );
  assert(
    byHash.upstreams.includes("head_refuse") &&
      byHash.upstreams.includes("history"),
    `by-hash must try head_refuse then history (got ${byHash.upstreams})`,
  );

  const frag = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${(FLOOR - 1000).toString(16)}`,
      toBlock: `0x${(FLOOR - 1).toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  assert(frag.ok, `fragment: ${JSON.stringify(frag.error)}`);
  assert(
    frag.upstream === "history",
    `fragment upstream must be history (got ${frag.upstream})`,
  );

  console.log(
    JSON.stringify(
      {
        mode: "design",
        ok: true,
        tip: { head: headTip, history: historyTip },
        tip_full_tx_hits: {
          head: headFullTxHits,
          history: historyFullTxHits,
        },
        by_hash: {
          upstream: byHash.upstream,
          upstreams: byHash.upstreams,
        },
      },
      null,
      2,
    ),
  );
}

/**
 * After a quiet window with no client traffic, history should not see a
 * 30s-default poller cadence (production history uses statePollerInterval 5m).
 * Count only latest/finalized block polls (evm_state_poller.go shape).
 */
async function mockCounters(port) {
  const res = await fetch(`http://127.0.0.1:${port}/counters`);
  assert(res.ok, `counters ${port}: HTTP ${res.status}`);
  return res.json();
}

async function mockReset(port) {
  const res = await fetch(`http://127.0.0.1:${port}/reset`, { method: "POST" });
  assert(res.ok, `reset ${port}: HTTP ${res.status}`);
  return res.json();
}

async function pollerIdle() {
  // Counters were reset by the harness before the quiet window.
  const history = await mockCounters(18545);
  const head = await mockCounters(18546);
  const historyPolls = Number(history.latest || 0) + Number(history.finalized || 0);
  // At default 30s: ≥2 ticks × 2 methods over ~45s (≥4). At 5m: 0 after sync.
  assert(
    historyPolls === 0,
    `history latest+finalized idle polls expected 0 at 5m interval (got latest=${history.latest} finalized=${history.finalized})`,
  );
  console.log(
    JSON.stringify({
      mode: "poller-idle",
      ok: true,
      history: { latest: history.latest, finalized: history.finalized },
      head_refuse: { latest: head.latest, finalized: head.finalized },
      window_note: "45s quiet; 5m statePollerInterval on history → 0 latest/finalized",
    }),
  );
}

async function failoverTip() {
  await waitReady();
  const tipHeight = HEAD + 50;
  let tip = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    tip = await rpc("eth_getBlockByNumber", [
      `0x${tipHeight.toString(16)}`,
      false,
    ]);
    if (tip.ok && tip.result != null && tip.upstream === "history") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert(
    tip != null && tip.ok && tip.result != null,
    `failover tip: ${JSON.stringify(tip?.error)}`,
  );
  assert(
    tip.upstream === "history",
    `failover tip must use history (got ${tip.upstream}; ${tip.upstreams})`,
  );
  console.log(
    JSON.stringify({
      mode: "failover-tip",
      ok: true,
      upstream: tip.upstream,
      upstreams: tip.upstreams,
    }),
  );
}

async function cacheWarm() {
  await waitReady();
  const warm = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(warm.ok && warm.result != null, `warm: ${JSON.stringify(warm.error)}`);
  console.log(
    JSON.stringify({
      mode: "cache-warm",
      ok: true,
      upstream: warm.upstream,
    }),
  );
}

async function cacheAfterHistoryStop() {
  await waitReady();
  const r = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(
    r.ok && r.result != null,
    `start after history stop must be cache-served: ${JSON.stringify(r.error)}`,
  );
  const cache = await fetch(ERPC, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBlockByNumber",
      params: [`0x${START.toString(16)}`, false],
    }),
  });
  const cacheHdr = cache.headers.get("x-erpc-cache") ?? "";
  const body = await cache.json();
  assert(body.result != null, "cached start missing result");
  assert(
    cacheHdr.toUpperCase().includes("HIT") ||
      (cache.headers.get("x-erpc-upstream") ?? "") === "",
    `expected cache HIT after history stop (x-erpc-cache=${cacheHdr})`,
  );
  console.log(
    JSON.stringify({
      mode: "cache-after-history-stop",
      ok: true,
      cache: cacheHdr,
    }),
  );
}

async function plantCacheDisabledAfterHistoryStop() {
  await waitReady();
  const r = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  const failed =
    !r.ok ||
    r.result == null ||
    (typeof r.error === "object" && r.error != null);
  expectRed(
    failed,
    `cache-disabled must fail start after history stop (ok=${r.ok}; upstream=${r.upstream})`,
  );
  console.log(
    JSON.stringify({
      mode: "plant-cache-disabled-after-history-stop",
      red: true,
      ok: r.ok,
      error: r.error,
    }),
  );
}

async function budgetExhaust() {
  await waitReady();
  // Tight harness budget (2/min on history-only). Unique below-floor blocks.
  let refused = 0;
  let okCount = 0;
  for (let i = 0; i < 8; i++) {
    const block = START + i;
    const r = await rpc("eth_getBlockByNumber", [
      `0x${block.toString(16)}`,
      false,
    ]);
    if (r.ok && r.result != null) {
      okCount += 1;
      continue;
    }
    const msg = JSON.stringify(r.error ?? "").toLowerCase();
    if (
      r.status === 429 ||
      msg.includes("rate") ||
      msg.includes("budget") ||
      msg.includes("limit")
    ) {
      refused += 1;
    }
  }
  assert(
    refused >= 1,
    `expected history budget refuse after burst (ok=${okCount}; refused=${refused})`,
  );
  console.log(
    JSON.stringify({
      mode: "budget-exhaust",
      ok: true,
      ok_count: okCount,
      refused,
    }),
  );
}

async function plantLowFloor() {
  await waitReady();
  const r = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  const headTried =
    r.upstream === "head_refuse" || r.upstreams.includes("head_refuse");
  expectRed(
    headTried,
    `head_refuse must be tried for start when floor is wrong (upstream=${r.upstream}; ${r.upstreams}; ok=${r.ok})`,
  );
  console.log(
    JSON.stringify({
      mode: "plant-low-floor",
      red: true,
      upstream: r.upstream,
      upstreams: r.upstreams,
    }),
  );
}

async function plantEmptyLogs() {
  await waitReady();
  const r = await rpc("eth_getLogs", [
    {
      fromBlock: `0x${START.toString(16)}`,
      toBlock: `0x${(START + 10).toString(16)}`,
      address: "0x0000000000000000000000000000000000000001",
    },
  ]);
  const marker = hasMarker(r.result);
  const emptyWon =
    r.ok &&
    (r.upstream === "head_empty" || r.upstreams.includes("head_empty")) &&
    !marker;
  expectRed(
    emptyWon,
    `empty upstream must win without marker (upstream=${r.upstream}; marker=${marker}; ok=${r.ok})`,
  );
  console.log(
    JSON.stringify({
      mode: "plant-empty-logs",
      red: true,
      upstream: r.upstream,
      has_marker: marker,
    }),
  );
}

async function main() {
  switch (MODE) {
    case "design":
      await design();
      break;
    case "poller-idle":
      await pollerIdle();
      break;
    case "failover-tip":
      await failoverTip();
      break;
    case "cache-warm":
      await cacheWarm();
      break;
    case "cache-after-history-stop":
      await cacheAfterHistoryStop();
      break;
    case "budget-exhaust":
      await budgetExhaust();
      break;
    case "plant-low-floor":
      await plantLowFloor();
      break;
    case "plant-empty-logs":
      await plantEmptyLogs();
      break;
    case "plant-cache-disabled-after-history-stop":
      await plantCacheDisabledAfterHistoryStop();
      break;
    default:
      throw new Error(`unknown EVIDENCE_MODE=${MODE}`);
  }
}

main().catch((err) => {
  console.error(`writer-client failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
