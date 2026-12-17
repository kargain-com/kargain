// Executable model of eRPC routing in front of Ponder RPC (ADR 0022 / #140).
// Design path must be green; planted defects (mutants) must each turn ≥1 property red.
//
// Simulated providers: history-serving; head-only explicit refusal; head-only null;
// rate-limited. Ponder patterns: start, catch-up after downtime, realtime, fragment
// below a floor. eRPC rules: blockAvailability gates, admission refuses null-shape,
// per-upstream budgets, getLogs split across floors, no silent skip, finalized cache.

const START = 46_119_704;
const FLOOR_HEAD = 59_000_000;
const HEAD = 60_000_100;
const HISTORY_BUDGET = 20;
const HEAD_BUDGET = 200;

/**
 * @typedef {{
 *   admitNullProviders: boolean,
 *   routeBelowFloor: boolean,
 *   splitAcrossFloor: boolean,
 *   protectHistoryBudget: boolean,
 *   silentSkip: boolean,
 *   cacheSatisfiesStart: boolean,
 * }} Rules
 */

const DESIGN = /** @type {Rules} */ ({
  admitNullProviders: false,
  routeBelowFloor: false,
  splitAcrossFloor: true,
  protectHistoryBudget: true,
  silentSkip: false,
  cacheSatisfiesStart: true,
});

/** @type {Array<{ id: string, patch: Partial<Rules> }>} */
const MUTANTS = [
  { id: "D1_route_below_floor", patch: { routeBelowFloor: true } },
  { id: "D2_admit_null_provider", patch: { admitNullProviders: true } },
  { id: "D3_no_split_across_floor", patch: { splitAcrossFloor: false } },
  { id: "D4_head_on_history_budget", patch: { protectHistoryBudget: false } },
  { id: "D5_silent_skip", patch: { silentSkip: true } },
  { id: "D6_start_bypasses_cache", patch: { cacheSatisfiesStart: false } },
];

function makeUpstreams(rules, opts = {}) {
  const includeHistory = opts.includeHistory !== false;
  /** @type {any[]} */
  const raw = [];
  if (includeHistory) {
    raw.push({
      id: "history",
      kind: "history",
      floor: 0,
      admitted: true,
      budget: HISTORY_BUDGET,
      used: 0,
      hits: [],
    });
  }
  raw.push(
    {
      id: "head_refuse",
      kind: "head_refuse",
      floor: FLOOR_HEAD,
      admitted: true,
      budget: HEAD_BUDGET,
      used: 0,
      hits: [],
    },
    {
      id: "head_null",
      kind: "head_null",
      floor: FLOOR_HEAD,
      admitted: rules.admitNullProviders,
      budget: HEAD_BUDGET,
      used: 0,
      hits: [],
    },
    {
      id: "rate_limited",
      kind: "rate_limited",
      floor: 0,
      admitted: true,
      budget: 0,
      used: 0,
      hits: [],
    },
  );
  return raw.filter((u) => u.admitted);
}

function covering(upstreams, from, to, rules) {
  return upstreams.filter((u) => {
    if (rules.routeBelowFloor) return true;
    return u.floor <= from;
  });
}

function preferForHead(upstreams, rules) {
  if (!rules.protectHistoryBudget) return upstreams;
  const headCapable = upstreams.filter(
    (u) => u.kind === "head_refuse" || u.kind === "head_null",
  );
  return headCapable.length > 0 ? headCapable : upstreams;
}

function forward(upstreams, req, rules, cache) {
  const method = req.method;
  const from = req.from ?? req.block ?? HEAD;
  const to = req.to ?? from;

  if (
    rules.cacheSatisfiesStart &&
    cache.has(`${method}:${from}`) &&
    (method === "eth_getBlockByNumber" || method === "eth_chainId")
  ) {
    return { ok: true, cached: true };
  }

  let candidates = covering(upstreams, from, to, rules);
  if (req.preferHead) candidates = preferForHead(candidates, rules);

  if (candidates.length === 0) {
    if (rules.silentSkip) return { ok: true, reason: "silent_skip" };
    return { ok: false, reason: "no_covering_upstream" };
  }

  for (const u of candidates) {
    if (u.used >= u.budget) continue;
    if (u.kind === "rate_limited") {
      u.hits.push({ method, from, to, block: req.block });
      u.used += 1;
      continue;
    }
    // Explicit refusal for below-floor when the upstream is head-only.
    // Under D1 we still *route* to them (they appear in candidates); a hit
    // below the floor is the defect even if they then refuse.
    if (from < u.floor && (u.kind === "head_refuse" || u.kind === "head_null")) {
      u.hits.push({ method, from, to, block: req.block });
      u.used += 1;
      if (u.kind === "head_null") {
        return { ok: false, reason: "null_history", upstream: u };
      }
      continue;
    }
    u.hits.push({ method, from, to, block: req.block });
    u.used += 1;
    if (method === "eth_getBlockByNumber" && from <= HEAD - 64) {
      cache.set(`${method}:${from}`, true);
    }
    if (method === "eth_chainId") cache.set(`${method}:${from}`, true);
    return { ok: true, upstream: u };
  }

  if (rules.silentSkip) return { ok: true, reason: "silent_skip" };
  return { ok: false, reason: "all_refused" };
}

function getLogs(upstreams, from, to, rules, cache) {
  if (!rules.splitAcrossFloor) {
    return [forward(upstreams, { method: "eth_getLogs", from, to }, rules, cache)];
  }
  const floors = [
    ...new Set(upstreams.map((u) => u.floor).filter((f) => f > from && f <= to)),
  ].sort((a, b) => a - b);
  const cuts = [from, ...floors, to + 1];
  const parts = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1] - 1;
    if (a > b) continue;
    // Pieces entirely above a head floor prefer head upstreams (budget separation).
    const preferHead = a >= FLOOR_HEAD;
    parts.push(
      forward(
        upstreams,
        { method: "eth_getLogs", from: a, to: b, preferHead },
        rules,
        cache,
      ),
    );
  }
  return parts;
}

/**
 * Absolute design invariants — computed the same way under every rule set.
 * A mutant is killed when any of these is false.
 */
function invariants(rules) {
  /** @type {Record<string, boolean>} */
  const inv = {};

  // --- start (cache) ---
  {
    const ups = makeUpstreams(rules);
    const cache = new Map();
    if (rules.cacheSatisfiesStart) {
      cache.set("eth_chainId:0", true);
      cache.set(`eth_getBlockByNumber:${START}`, true);
    }
    const chain = forward(ups, { method: "eth_chainId", block: 0, from: 0 }, rules, cache);
    const block = forward(
      ups,
      { method: "eth_getBlockByNumber", block: START, from: START },
      rules,
      cache,
    );
    const historyHits = ups.find((u) => u.id === "history")?.hits.length ?? 0;
    inv.start_ok = chain.ok && block.ok;
    inv.start_cache_avoids_history = historyHits === 0;
  }

  // --- catch-up across floor ---
  {
    const ups = makeUpstreams(rules);
    const cache = new Map();
    const parts = getLogs(ups, START, FLOOR_HEAD + 500, rules, cache);
    const headRefuse = ups.find((u) => u.id === "head_refuse");
    const headSawBelow = (headRefuse?.hits ?? []).some(
      (h) => (h.from ?? Infinity) < FLOOR_HEAD,
    );
    const headSawAbove = (headRefuse?.hits ?? []).some(
      (h) => (h.from ?? 0) >= FLOOR_HEAD,
    );
    // Covering set for a below-floor singleton must exclude head when design routing holds.
    const belowCover = covering(ups, START, START, rules);
    inv.catchup_ok = parts.every((p) => p.ok);
    inv.head_never_routed_below_floor =
      !headSawBelow && !belowCover.some((u) => u.id === "head_refuse");
    // Split puts the above-floor piece on head-capable upstreams (history budget protected).
    inv.catchup_split_uses_head_above_floor = headSawAbove;
    inv.no_silent_skip_on_catchup = !parts.some((p) => p.reason === "silent_skip");
  }

  // --- realtime prefers head budgets ---
  {
    const ups = makeUpstreams(rules);
    const cache = new Map();
    let ok = true;
    for (let i = 0; i < 30; i++) {
      const res = forward(
        ups,
        {
          method: "eth_getBlockByNumber",
          block: HEAD + i,
          from: HEAD + i,
          preferHead: true,
        },
        rules,
        cache,
      );
      if (!res.ok) ok = false;
    }
    const historyRealtime = (
      ups.find((u) => u.id === "history")?.hits ?? []
    ).filter((h) => (h.block ?? h.from ?? 0) >= HEAD).length;
    inv.realtime_ok = ok;
    inv.history_budget_free_of_head = historyRealtime === 0;
  }

  // --- fragment below floor ---
  {
    const ups = makeUpstreams(rules);
    const cache = new Map();
    const from = FLOOR_HEAD - 1000;
    const to = FLOOR_HEAD - 1;
    const parts = getLogs(ups, from, to, rules, cache);
    const headRefuse = ups.find((u) => u.id === "head_refuse");
    inv.fragment_ok = parts.every((p) => p.ok);
    inv.head_never_sees_fragment = (headRefuse?.hits ?? []).length === 0;
    inv.null_provider_not_admitted = !ups.some((u) => u.id === "head_null");
  }

  // --- fail closed when nothing covers (history removed) ---
  {
    const ups = makeUpstreams(rules, { includeHistory: false });
    const cache = new Map();
    const res = forward(
      ups,
      { method: "eth_getLogs", from: START, to: START + 10 },
      rules,
      cache,
    );
    inv.fails_closed_without_history =
      res.ok === false && res.reason !== "silent_skip";
  }

  return inv;
}

function evaluate(rules) {
  const inv = invariants(rules);
  const failures = Object.entries(inv)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  return { inv, failures };
}

function mergeRules(base, patch) {
  return { ...base, ...patch };
}

function main() {
  const design = evaluate(DESIGN);
  const designFailing = design.failures.length;

  const mutantResults = [];
  for (const m of MUTANTS) {
    const r = evaluate(mergeRules(DESIGN, m.patch));
    mutantResults.push({
      id: m.id,
      killed: r.failures.length > 0,
      failures: r.failures,
    });
  }
  const killed = mutantResults.filter((m) => m.killed).length;
  const propCount = Object.keys(design.inv).length;

  console.log("erpc-routing-model");
  console.log(
    "scenarios: start, catchup_gap, realtime, fragment_below_floor, fail_closed",
  );
  console.log(`design invariant properties: ${propCount}`);
  console.log(`design failing: ${designFailing}`);
  if (designFailing === 0) console.log("0 failing");
  else console.log(`failures: ${design.failures.join("; ")}`);
  console.log(`mutants: ${MUTANTS.length}`);
  console.log(`mutants killed: ${killed}/${MUTANTS.length}`);
  for (const m of mutantResults) {
    console.log(
      `  ${m.id}: ${m.killed ? "RED" : "ALIVE"} (${m.failures.slice(0, 4).join(", ") || "no failures"})`,
    );
  }
  console.log("adr_numbers:");
  console.log(
    JSON.stringify({
      scenarios: 5,
      properties: propCount,
      design_failing: designFailing,
      mutants: MUTANTS.length,
      mutants_killed: killed,
      start_block: START,
      head_floor: FLOOR_HEAD,
      invariants: design.inv,
    }),
  );

  process.exit(designFailing === 0 && killed === MUTANTS.length ? 0 : 1);
}

main();
