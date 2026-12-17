#!/usr/bin/env node
/**
 * ADR 0022 evidence writer against pinned eRPC + recorded mocks.
 * Routing assertions use eRPC response headers (x-erpc-upstream), not bind-mount
 * hit logs (unreliable on Docker Desktop file shares).
 *
 * Modes via EVIDENCE_MODE:
 *   design | failover-tip | failover-primary-removed | cache-warm |
 *   cache-after-covering-stop | budget-exhaust | poller-idle |
 *   plant-low-floor | plant-empty-logs | plant-cache-disabled-after-covering-stop
 */
const ERPC = process.env.ERPC_URL || "http://127.0.0.1:14000/main/evm/84532";
const MODE = process.env.EVIDENCE_MODE || "design";
const START = 46_119_704;
const FLOOR = 59_500_000;
const HEAD = 60_000_100;
const START_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MARKER = "0x00000000000000000000000000000000000000aa";

const PORT_PRIMARY_A = 18545;
const PORT_PRIMARY_B = 18546;
const PORT_PROTECTED = 18547;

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

async function design() {
  await waitReady();

  const chain = await rpc("eth_chainId", []);
  assert(chain.ok, `eth_chainId: ${JSON.stringify(chain.error)}`);

  // By-hash BEFORE any numeric start fetch so eRPC has not mapped the hash
  // (ADR §c fail-open). primary_b refuses; a covering primary answers.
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
    byHash.upstream === "primary_a" ||
      byHash.upstream === "protected" ||
      byHash.upstreams.includes("primary_a") ||
      byHash.upstreams.includes("protected"),
    `by-hash must be answered by a covering upstream (upstream=${byHash.upstream}; ${byHash.upstreams})`,
  );
  assert(
    byHash.upstreams.includes("primary_b"),
    `by-hash fail-open must try primary_b (got ${byHash.upstreams})`,
  );

  const startBlock = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(
    startBlock.ok && startBlock.result != null,
    `start block: ${JSON.stringify(startBlock.error)}`,
  );
  // Floor-0 primary preferred over protected for start.
  assert(
    startBlock.upstream === "primary_a" ||
      startBlock.upstreams.includes("primary_a"),
    `start must come from primary_a (upstream=${startBlock.upstream})`,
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
  assert(hasMarker(catchup.result), "catchup must carry covering marker log");
  assert(
    catchup.upstream === "primary_a" || catchup.upstream === "protected",
    `catchup must be a covering upstream (got ${catchup.upstream}; ${catchup.upstreams})`,
  );

  // Tip polls with full transactions — must stay on primaries; protected = 0.
  await mockReset(PORT_PRIMARY_A);
  await mockReset(PORT_PRIMARY_B);
  await mockReset(PORT_PROTECTED);
  let primaryTip = 0;
  let protectedTip = 0;
  for (let i = 0; i < 10; i++) {
    const tip = await rpc("eth_getBlockByNumber", [
      `0x${(HEAD + i).toString(16)}`,
      true,
    ]);
    assert(tip.ok && tip.result != null, `tip ${i}: ${JSON.stringify(tip.error)}`);
    if (tip.upstream === "primary_a" || tip.upstream === "primary_b") {
      primaryTip += 1;
    }
    if (tip.upstream === "protected") protectedTip += 1;
  }
  assert(primaryTip >= 8, `primary tip hits expected ≥8, got ${primaryTip}`);
  assert(protectedTip === 0, `protected tip hits expected 0, got ${protectedTip}`);

  const protectedC = await mockCounters(PORT_PROTECTED);
  const primaryAC = await mockCounters(PORT_PRIMARY_A);
  const primaryBC = await mockCounters(PORT_PRIMARY_B);
  assert(
    Number(protectedC.fullTxTip || 0) === 0,
    `protected must receive 0 full-tx tip hits while primaries healthy (got ${protectedC.fullTxTip})`,
  );
  const primaryFullTx =
    Number(primaryAC.fullTxTip || 0) + Number(primaryBC.fullTxTip || 0);
  assert(
    primaryFullTx >= 8,
    `primaries must serve full-tx tip hits (got ${primaryFullTx})`,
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
    frag.upstream === "primary_a" || frag.upstream === "protected",
    `fragment upstream must cover below floor (got ${frag.upstream})`,
  );

  console.log(
    JSON.stringify(
      {
        mode: "design",
        ok: true,
        tip: { primary: primaryTip, protected: protectedTip },
        tip_full_tx_hits: {
          primary: primaryFullTx,
          protected: Number(protectedC.fullTxTip || 0),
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
 * Protected uses statePollerInterval 5m — no latest/finalized during a 45s quiet.
 * Primaries keep the default 30s poller.
 */
async function pollerIdle() {
  const protectedC = await mockCounters(PORT_PROTECTED);
  const protectedPolls =
    Number(protectedC.latest || 0) + Number(protectedC.finalized || 0);
  assert(
    protectedPolls === 0,
    `protected latest+finalized idle polls expected 0 at 5m interval (got latest=${protectedC.latest} finalized=${protectedC.finalized})`,
  );
  console.log(
    JSON.stringify({
      mode: "poller-idle",
      ok: true,
      protected: {
        latest: protectedC.latest,
        finalized: protectedC.finalized,
      },
      window_note:
        "45s quiet; 5m statePollerInterval on protected → 0 latest/finalized",
    }),
  );
}

/** Stop primary_b; tip must fail over to primary_a (not protected). */
async function failoverTip() {
  await waitReady();
  const tipHeight = HEAD + 50;
  let tip = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    tip = await rpc("eth_getBlockByNumber", [
      `0x${tipHeight.toString(16)}`,
      true,
    ]);
    if (tip.ok && tip.result != null && tip.upstream === "primary_a") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert(
    tip != null && tip.ok && tip.result != null,
    `failover tip: ${JSON.stringify(tip?.error)}`,
  );
  assert(
    tip.upstream === "primary_a",
    `failover tip must use primary_a (got ${tip.upstream}; ${tip.upstreams})`,
  );
  assert(
    tip.upstream !== "protected",
    "failover tip must not use protected while another primary is healthy",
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

/** Stop primary_a; tip must still be served by primary_b. */
async function failoverPrimaryRemoved() {
  await waitReady();
  const tipHeight = HEAD + 80;
  let tip = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    tip = await rpc("eth_getBlockByNumber", [
      `0x${tipHeight.toString(16)}`,
      true,
    ]);
    if (tip.ok && tip.result != null && tip.upstream === "primary_b") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert(
    tip != null && tip.ok && tip.result != null,
    `primary-removed tip: ${JSON.stringify(tip?.error)}`,
  );
  assert(
    tip.upstream === "primary_b",
    `with primary_a removed tip must use primary_b (got ${tip.upstream}; ${tip.upstreams})`,
  );
  console.log(
    JSON.stringify({
      mode: "failover-primary-removed",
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

async function cacheAfterCoveringStop() {
  await waitReady();
  const r = await rpc("eth_getBlockByNumber", [
    `0x${START.toString(16)}`,
    false,
  ]);
  assert(
    r.ok && r.result != null,
    `start after covering stop must be cache-served: ${JSON.stringify(r.error)}`,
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
    `expected cache HIT after covering stop (x-erpc-cache=${cacheHdr})`,
  );
  console.log(
    JSON.stringify({
      mode: "cache-after-covering-stop",
      ok: true,
      cache: cacheHdr,
    }),
  );
}

async function plantCacheDisabledAfterCoveringStop() {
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
    `cache-disabled must fail start after covering stop (ok=${r.ok}; upstream=${r.upstream})`,
  );
  console.log(
    JSON.stringify({
      mode: "plant-cache-disabled-after-covering-stop",
      red: true,
      ok: r.ok,
      error: r.error,
    }),
  );
}

async function budgetExhaust() {
  await waitReady();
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
    `expected protected budget refuse after burst (ok=${okCount}; refused=${refused})`,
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
    r.upstream === "primary_b" || r.upstreams.includes("primary_b");
  expectRed(
    headTried,
    `primary_b must be tried for start when floor is wrong (upstream=${r.upstream}; ${r.upstreams}; ok=${r.ok})`,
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
    case "failover-primary-removed":
      await failoverPrimaryRemoved();
      break;
    case "cache-warm":
      await cacheWarm();
      break;
    case "cache-after-covering-stop":
      await cacheAfterCoveringStop();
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
    case "plant-cache-disabled-after-covering-stop":
      await plantCacheDisabledAfterCoveringStop();
      break;
    default:
      throw new Error(`unknown EVIDENCE_MODE=${MODE}`);
  }
}

main().catch((err) => {
  console.error(`writer-client failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
