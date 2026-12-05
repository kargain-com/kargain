// Executable model of the proposed storage deposit + upload automaton (ADR 0017).
// Owners are generators that yield effects; the scheduler runs them against a
// simulated world (EVM or SVM chain, wallet, Turbo payment + upload services,
// browser localStorage + Web Locks). Crash is injected after every mutation.
// Planted defects (mutants) must make at least one property fail.

import { MODEL_SCENARIO_NAMES, RESIDUAL_SCENARIO_NAMES } from "./storage-automaton-scenario-names.ts";

const DEP = "TURBO_DEPOSIT";
const PAYER = "USER";
const NET_WINC_PER_BASE = 13n; // after Turbo's crypto top-up fee
const GROSS_WINC_PER_BASE = 20n; // before fee (what a naive client would use)
const PER_ITEM = 50n;
const PER_BYTE = 1n;
const MAX_FREE_ITEM = 100;
const OWN_CONF_EVM = 1;
const OWN_CONF_SVM = 2; // "finalized"
const SVM_LAST_VALID_SPAN = 20;
const EVM_ABANDON_AFTER = 40;
const EVM_FINAL_DEPTH = 4; // stands in for the "finalized" block tag // ticks with no visible tx and empty mempool

const price = (size) => PER_ITEM + PER_BYTE * BigInt(size);

// ---------------------------------------------------------------- world

function makeWorld(cfg) {
  return {
    cfg,
    time: 0,
    height: 0,
    txs: new Map(),
    minedNonce: 0,
    nextHash: 1,
    held: [],
    balance: cfg.initialBalance ?? 0n,
    credited: new Set(),
    pendingSeen: new Set(),
    freeRemaining: cfg.freeBytes ?? 0,
    freeAdvertised: cfg.freeAdvertised ?? cfg.freeBytes ?? 0,
    stored: new Set(),
    charged: new Map(),
    submitFailures: cfg.submitFailures ?? 0,
    uploadFailures: [...(cfg.uploadFailures ?? [])],
    store: new Map(),
    lockHolder: null,
    deposits: [], // {hash, openBefore:[hashes]}
    scheduled: [],
    sendCount: 0,
  };
}

function seedWorld(w) {
  if (w.cfg.walletQueuedOther) {
    // the wallet already holds a signed dApp tx at the next nonce and broadcasts it a bit later
    const tx = newTx(w, { to: "DAPP", value: 0n, nonce: w.minedNonce, status: "held" });
    w.held.push({ tx, releaseAt: 12 });
  }
  return w;
}

function isDeposit(tx) {
  return tx.from === PAYER && tx.to === DEP;
}

function depositOpen(w, tx) {
  if (!isDeposit(tx)) return false;
  if (tx.status === "mempool" || tx.status === "held") return true;
  if (tx.status === "mined" && !w.credited.has(tx.hash)) return true;
  return false;
}

function newTx(w, fields) {
  const tx = { hash: `tx${w.nextHash++}`, from: PAYER, minedAt: null, broadcastAt: w.time, ...fields };
  w.txs.set(tx.hash, tx);
  return tx;
}

function walletNonce(w) {
  let n = w.minedNonce;
  for (const tx of w.txs.values()) {
    if (tx.from === PAYER && (tx.status === "mempool" || tx.status === "held") && tx.nonce >= n) n = tx.nonce + 1;
  }
  return n;
}

function rpcPendingNonce(w) {
  let n = w.minedNonce;
  for (const tx of w.txs.values()) {
    if (tx.from === PAYER && tx.status === "mempool" && tx.nonce >= n) n = tx.nonce + 1;
  }
  return n;
}

function mine(w) {
  w.height += 1;
  if (w.cfg.chain === "evm") {
    for (;;) {
      const cands = [...w.txs.values()].filter((t) => t.status === "mempool" && t.nonce === w.minedNonce);
      if (cands.length === 0) break;
      cands.sort((a, b) => a.broadcastAt - b.broadcastAt || a.hash.localeCompare(b.hash));
      const win = cands[cands.length - 1];
      win.status = "mined";
      win.minedAt = w.height;
      for (const c of cands) if (c !== win) c.status = "dropped";
      w.minedNonce += 1;
    }
    for (const t of w.txs.values()) if (t.status === "mempool" && t.nonce < w.minedNonce) t.status = "dropped";
  } else {
    for (const t of w.txs.values()) {
      if (t.status !== "mempool") continue;
      if (w.height <= t.lastValid) {
        t.status = "mined";
        t.minedAt = w.height;
      } else t.status = "dropped";
    }
  }
}

function conf(w, tx) {
  return tx.status === "mined" ? w.height - tx.minedAt + 1 : 0;
}

function credit(w, tx) {
  if (w.credited.has(tx.hash)) return;
  w.credited.add(tx.hash);
  w.balance += tx.value * NET_WINC_PER_BASE;
}

function tick(w) {
  w.time += 1;
  for (const h of w.held) {
    if (h.releaseAt != null && h.releaseAt <= w.time && h.tx.status === "held") {
      h.tx.status = "mempool";
      h.tx.broadcastAt = w.time;
    }
  }
  for (const ev of w.scheduled) {
    if (!ev.done && ev.at <= w.time) {
      ev.done = true;
      ev.run(w);
    }
  }
  if (w.time % 2 === 0) mine(w);
  if (w.cfg.credit === "background") {
    for (const h of w.pendingSeen) {
      const tx = w.txs.get(h);
      if (tx && conf(w, tx) >= w.cfg.serviceConf) credit(w, tx);
    }
  }
}

// ---------------------------------------------------------------- effects

const MUTATING = new Set(["write", "send", "submit", "post"]);

function exec(w, tab, eff) {
  switch (eff.op) {
    case "lock":
      if (tab.m.noLock) return true;
      if (w.lockHolder == null || w.lockHolder === tab.id) {
        w.lockHolder = tab.id;
        return true;
      }
      return WAIT;
    case "unlock":
      if (w.lockHolder === tab.id) w.lockHolder = null;
      return true;
    case "read": {
      const v = w.store.get("rec");
      return v == null ? null : JSON.parse(v);
    }
    case "write":
      w.store.set("rec", JSON.stringify({ v: 2, entries: eff.entries }, (k, x) => (typeof x === "bigint" ? `${x}n` : x)));
      return true;
    case "now":
      return w.time;
    case "sleep":
      for (let i = 0; i < eff.ticks; i++) tick(w);
      return true;
    case "balance":
      return w.balance;
    case "freeStatus":
      return w.freeAdvertised;
    case "quote":
      return eff.amount * NET_WINC_PER_BASE;
    case "intentContext":
      return w.cfg.chain === "evm"
        ? { nonce: rpcPendingNonce(w) }
        : { blockhash: w.height, lastValid: w.height + SVM_LAST_VALID_SPAN };
    case "send": {
      w.sendCount += 1;
      const ev = (w.cfg.sendEvents ?? [])[w.sendCount - 1] ?? null;
      if (ev === "reject") return { rejected: true };
      if (ev === "hold-never") return KILL; // tab closed; the wallet request was never approved
      const fields =
        w.cfg.chain === "evm"
          ? { to: DEP, value: eff.amount, nonce: walletNonce(w) }
          : { to: DEP, value: eff.amount, blockhash: eff.ctx.blockhash, lastValid: eff.ctx.lastValid };
      const tx = newTx(w, { ...fields, status: "mempool" });
      w.deposits.push({
        hash: tx.hash,
        openBefore: [...w.txs.values()].filter((t) => t !== tx && depositOpen(w, t)).map((t) => t.hash),
      });
      if (ev && ev.startsWith("hold")) {
        tx.status = "held";
        const d = ev === "hold-short" ? 6 : ev === "hold-mid" ? 14 : ev === "hold-long" ? 120 : null;
        w.held.push({ tx, releaseAt: d == null ? null : w.time + d });
        return KILL; // tab closed while the wallet prompt was open
      }
      if (ev === "cancel-reorg") {
        const repl = newTx(w, { to: PAYER, value: 0n, nonce: tx.nonce, status: "mempool", broadcastAt: w.time + 0.5 });
        w.scheduled.push({
          at: w.time + 5,
          run: (ww) => {
            if (repl.status === "mined" && conf(ww, repl) < EVM_FINAL_DEPTH) {
              tx.status = "mined";
              tx.minedAt = repl.minedAt;
              repl.status = "dropped";
            }
          },
        });
      }
      if (ev === "speedup" || ev === "cancel") {
        tx.status = "mempool";
        const repl = newTx(w, {
          to: ev === "speedup" ? DEP : PAYER,
          value: ev === "speedup" ? eff.amount : 0n,
          nonce: tx.nonce,
          status: "mempool",
          broadcastAt: w.time + 0.5,
        });
        if (ev === "speedup") w.deposits.push({ hash: repl.hash, openBefore: [], replacementOf: tx.hash });
      }
      if (ev === "other-tx-after") {
        w.scheduled.push({ at: w.time + 1, run: (ww) => newTx(ww, { to: "DAPP", value: 0n, nonce: walletNonce(ww), status: "mempool" }) });
      }
      return { hash: tx.hash };
    }
    case "findIntent":
      return findIntent(w, tab, eff.entry, eff.claimed);
    case "confirm":
      return confirmTx(w, eff.txId, eff.entry);
    case "submit": {
      if (w.submitFailures > 0) {
        w.submitFailures -= 1;
        return "unavailable";
      }
      const tx = w.txs.get(eff.txId);
      if (!tx || tx.status !== "mined") return "not_seen";
      if (tx.to !== DEP) return "failed";
      const c = conf(w, tx);
      if (c < (w.cfg.serviceLag ?? 0)) return "not_seen";
      if (c < w.cfg.serviceConf) {
        w.pendingSeen.add(tx.hash);
        return "pending";
      }
      credit(w, tx);
      return "credited";
    }
    case "status":
      return w.stored.has(eff.id) ? "exists" : "absent";
    case "post": {
      const fail = w.uploadFailures.length > 0 ? w.uploadFailures.shift() : null;
      if (fail === "before") return { code: 0 };
      const res = applyPost(w, eff.item);
      if (fail === "after") return { code: 0 };
      return res;
    }
    default:
      throw new Error(`unknown op ${eff.op}`);
  }
}

function applyPost(w, item) {
  if (w.stored.has(item.id)) {
    if (!w.cfg.dupCharges) return { code: 202 };
  }
  // Throwaway photo items are free by construction (fresh owner free lifetime).
  const free =
    item.free === true ||
    (item.size <= MAX_FREE_ITEM && w.freeRemaining >= item.size);
  const cost = free ? 0n : price(item.size);
  if (w.balance < cost) {
    w.freeAdvertised = w.freeRemaining;
    return { code: 402 };
  }
  w.balance -= cost;
  if (free && item.free !== true) w.freeRemaining -= item.size;
  w.stored.add(item.id);
  w.charged.set(item.id, (w.charged.get(item.id) ?? 0) + 1);
  return { code: 200 };
}

function findIntent(w, tab, e, claimed) {
  const matches = (t) =>
    t.from === PAYER && t.status === "mined" && !claimed.includes(t.hash) &&
    (tab.m.intentMatchAny || (t.to === DEP && t.value === e.amount));
  if (w.cfg.chain === "evm") {
    const found = [...w.txs.values()]
      .filter((t) => t.nonce >= e.nonce && matches(t))
      .sort((a, b) => a.nonce - b.nonce)[0];
    if (found) return { found: found.hash };
    if (rpcPendingNonce(w) === w.minedNonce && w.time - e.createdAt > EVM_ABANDON_AFTER) return { abandon: true };
    return { unknown: true };
  }
  const found = [...w.txs.values()].find((t) => matches(t) && t.blockhash === e.blockhash);
  if (found) return { found: found.hash };
  if (tab.m.svmPrematureNotSent && w.time - e.createdAt > 2) return { notSent: true };
  if (w.height > e.lastValid) return { notSent: true };
  return { unknown: true };
}

let currentTab = null;
const tabM = () => currentTab?.m ?? {};

function confirmTx(w, txId, e) {
  const tx = w.txs.get(txId);
  if (!tx) return { kind: "pending" };
  if (w.cfg.chain === "evm") {
    if (tx.status === "mined") return conf(w, tx) >= OWN_CONF_EVM ? { kind: "landed" } : { kind: "pending" };
    if (tx.status === "dropped") {
      const winner = [...w.txs.values()].find((t) => t.from === PAYER && t.status === "mined" && t.nonce === tx.nonce);
      if (!winner) return { kind: "pending" };
      if (!tabM(w).cancelAtOneConf && conf(w, winner) < EVM_FINAL_DEPTH) return { kind: "pending" };
      if (winner.to === DEP && winner.value >= e.amount) return { kind: "replaced", hash: winner.hash };
      return { kind: "cancelled" };
    }
    return { kind: "pending" };
  }
  if (tx.status === "mined") return conf(w, tx) >= OWN_CONF_SVM ? { kind: "landed" } : { kind: "pending" };
  if (tx.status === "dropped") return { kind: "expired" };
  return { kind: "pending" };
}

const WAIT = Symbol("wait");
const KILL = Symbol("kill");

// ---------------------------------------------------------------- owners (the design under test)

const blocking = (e) => e.phase === "intent" || e.phase === "sent" || e.phase === "landed";

function* resolveEntry(m, e, claimed) {
  if (e.phase === "intent" || e.phase === "abandoned") {
    const f = yield { op: "findIntent", entry: e, claimed };
    if (f.found) e = { ...e, phase: "sent", txId: f.found };
    else if (f.notSent) return null;
    else if (f.abandon) return { ...e, phase: "abandoned" };
    else return e;
  }
  if (e.phase === "sent") {
    const c = yield { op: "confirm", txId: e.txId, entry: e };
    if (c.kind === "cancelled" || c.kind === "expired") return null;
    if (c.kind === "replaced") return yield* resolveEntry(m, { ...e, txId: c.hash }, claimed);
    if (c.kind === "pending") return e;
    e = { ...e, phase: "landed" };
  }
  if (e.phase === "landed") {
    const s = yield { op: "submit", txId: e.txId };
    if (s === "credited" || s === "failed") return null;
    if (m.clearOnSubmitPending && s === "pending") return null;
    if (m.clearOnNotSeen && s === "not_seen") return null;
    return e;
  }
  return e;
}

function* resolveAll(m, entries) {
  const out = [];
  let changed = false;
  for (const e of entries) {
    const claimed = entries.filter((x) => x.txId && x !== e).map((x) => x.txId);
    const r = yield* resolveEntry(m, e, claimed);
    if (JSON.stringify(r, big) !== JSON.stringify(e, big)) changed = true;
    if (r) out.push(r);
  }
  if (changed) yield { op: "write", entries: out };
  return out;
}

const big = (k, x) => (typeof x === "bigint" ? `${x}n` : x);
const unbig = (k, x) => (typeof x === "string" && /^\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x);

function* quoteAmount(m, shortfall) {
  const withBuffer = (shortfall * 11n + 9n) / 10n;
  if (m.grossRate) return (withBuffer + GROSS_WINC_PER_BASE - 1n) / GROSS_WINC_PER_BASE;
  let amount = (withBuffer + NET_WINC_PER_BASE - 1n) / NET_WINC_PER_BASE;
  for (;;) {
    const winc = yield { op: "quote", amount };
    if (winc >= shortfall) return amount;
    amount += 1n;
  }
}

function* ensureCredit(m, ids, needed) {
  yield { op: "lock" };
  const r = yield* ensureCreditLocked(m, ids, needed);
  yield { op: "unlock" };
  return r;
}

function* ensureCreditLocked(m, ids, needed) {
  const raw = yield { op: "read" };
  let entries = raw ? raw.entries.map((e) => JSON.parse(JSON.stringify(e), unbig)) : [];
  entries = yield* resolveAll(m, entries);
  const bal = yield { op: "balance" };
  if (bal >= needed) {
    if (m.clearOnBalance && entries.length > 0) yield { op: "write", entries: [] };
    return "ok";
  }
  if (entries.some(blocking)) return "pending";
  const amount = yield* quoteAmount(m, needed - bal);
  const now = yield { op: "now" };
  const ctx = yield { op: "intentContext" };
  let entry = { id: `e${ids.next++}`, phase: "intent", amount, createdAt: now, ...ctx };
  if (!m.noIntent) {
    entries = [...entries, entry];
    yield { op: "write", entries };
  }
  const sent = yield { op: "send", amount, ctx };
  if (sent.rejected) {
    if (!m.noIntent) {
      entries = entries.filter((e) => e.id !== entry.id);
      yield { op: "write", entries };
    }
    return "rejected";
  }
  entry = { ...entry, phase: "sent", txId: sent.hash };
  entries = m.noIntent ? [...entries, entry] : entries.map((e) => (e.id === entry.id ? entry : e));
  yield { op: "write", entries };
  entries = yield* resolveAll(m, entries);
  const bal2 = yield { op: "balance" };
  return bal2 >= needed ? "ok" : "pending";
}

function signItems(sess) {
  // Top-level free photo items + user-signed metadata that names the photo ids.
  const k = sess.signSeq++;
  const photoA = { id: `photo-a-${sess.tag}-${k}`, size: 70, free: true };
  const photoB = { id: `photo-b-${sess.tag}-${k}`, size: 70, free: true };
  const meta = {
    id: `meta-${sess.tag}-${k}`,
    size: 80,
    refs: [photoA.id, photoB.id],
  };
  return sess.cfg.metaOnly
    ? [{ id: meta.id, size: meta.size }]
    : [photoA, photoB, meta];
}

function* waitCredit(m, ids, needed) {
  for (let i = 0; i < (m.noWait ? 1 : 12); i++) {
    const c = yield* ensureCredit(m, ids, needed);
    if (c !== "pending") return c;
    yield { op: "sleep", ticks: 5 };
  }
  return "pending";
}

function* postItem(m, sess, it0, ids, remaining) {
  let it = it0;
  let paid402 = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0 && m.resignOnRetry) it = { ...it, id: `${it.id}-r${attempt}` };
    if (attempt > 0 && !m.noStatusCheck) {
      const s = yield { op: "status", id: it.id };
      if (s === "exists") return { ok: true, id: it.id };
    }
    const r = yield { op: "post", item: it };
    if (r.code === 200 || r.code === 202) return { ok: true, id: it.id };
    if (r.code === 402) {
      if (it.free === true) return { ok: false, why: "photo_payment_required" };
      if (paid402) return { ok: false, why: "credit_short" };
      paid402 = true;
      const c = yield* waitCredit(m, ids, remaining.reduce((a, x) => a + price(x.size), 0n));
      if (c !== "ok") return { ok: false, why: c };
      continue;
    }
    if (r.code === 0 || r.code >= 500) continue;
    return { ok: false, why: "refused" };
  }
  return { ok: false, why: "unavailable" };
}

function* uploadSession(m, sess, ids) {
  const items = signItems(sess);
  let freeLeft = yield { op: "freeStatus" };
  let needed = 0n;
  for (const it of items) {
    if (it.free === true) continue; // photos never drive a deposit
    if (it.size <= MAX_FREE_ITEM && freeLeft >= it.size) freeLeft -= it.size;
    else needed += price(it.size);
  }
  const c = yield* waitCredit(m, ids, needed);
  if (c !== "ok") return { done: false, why: c };
  const accepted = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const remainingPaid = items
      .slice(i)
      .filter((x) => x.free !== true)
      .map((x) => ({ size: x.size }));
    const r = yield* postItem(m, sess, it, ids, remainingPaid);
    if (!r.ok) return { done: false, why: r.why };
    accepted.push(r.id);
  }
  return {
    done: true,
    signed: items.map((i) => i.id),
    accepted,
    refs: items.find((i) => i.refs)?.refs,
  };
}

// ---------------------------------------------------------------- scheduler

function runTabs(w, tabs, crash) {
  // round-robin interleaving; returns per-tab results
  let guard = 0;
  while (tabs.some((t) => !t.dead && !t.result)) {
    if (++guard > 20000) throw new Error("scheduler guard");
    for (const t of tabs) {
      if (t.dead || t.result) continue;
      const eff = t.pendingEff;
      currentTab = t;
      const res = exec(w, t, eff);
      if (process.env.TRACE) console.log(t.id, w.time, eff.op, eff.op === "send" ? String(eff.amount) : eff.op === "post" ? eff.item.id : "", typeof res === "symbol" ? String(res) : JSON.stringify(res, big), "bal", String(w.balance));
      tick(w);
      if (res === WAIT) continue;
      if (res === KILL) {
        killTab(w, t);
        continue;
      }
      if (eff.op === "post" && res && (res.code === 200 || res.code === 202 || res.code === 0)) t.posted = (t.posted ?? 0) + 1;
      if (MUTATING.has(eff.op)) {
        crash.count += 1;
        if (crash.count === crash.at) {
          killTab(w, t);
          continue;
        }
      }
      const step = t.gen.next(res);
      if (step.done) t.result = step.value;
      else t.pendingEff = step.value;
    }
  }
  return tabs.map((t) => t.result ?? { done: false, why: "killed" });
}

function killTab(w, t) {
  t.dead = true;
  if ((t.posted ?? 0) > 0) w.partialPostCrash = true; // re-sign on next visit; posted items are orphaned
  if (w.lockHolder === t.id) w.lockHolder = null; // browser releases Web Locks on tab death
}

function makeTab(id, m, sess, ids, resolveOnly = false) {
  const gen = resolveOnly ? ensureCredit(m, ids, 0n) : uploadSession(m, sess, ids);
  const first = gen.next();
  return { id, m, gen, pendingEff: first.value, dead: false, result: first.done ? first.value : null };
}

// ---------------------------------------------------------------- properties

function checkProperties(w, final, cfg) {
  const v = [];
  // P1: no deposit broadcast while an earlier deposit was open, where both ended mined (real double payment)
  for (const d of w.deposits) {
    if (d.replacementOf) continue;
    const tx = w.txs.get(d.hash);
    if (tx.status !== "mined") continue;
    for (const h of d.openBefore) {
      const o = w.txs.get(h);
      if (o.status === "mined") v.push(`P1 double payment: ${h} open when ${d.hash} sent; both mined`);
    }
  }
  // P2: every mined deposit is credited (no lost funds)
  for (const tx of w.txs.values()) {
    if (isDeposit(tx) && tx.status === "mined" && !w.credited.has(tx.hash)) v.push(`P2 lost funds: ${tx.hash} mined, never credited`);
  }
  // P3: no item charged twice
  for (const [id, n] of w.charged) if (n > 1) v.push(`P3 double charge: ${id} x${n}`);
  // P4: liveness
  if (!final?.done) v.push(`P4 not done: ${final?.why}`);
  // P5: ids stable and references resolvable
  if (final?.done) {
    if (JSON.stringify(final.signed) !== JSON.stringify(final.accepted)) v.push(`P5 ids changed: signed ${final.signed} accepted ${final.accepted}`);
    const refs = final.refs;
    if (Array.isArray(refs)) {
      for (const id of refs) {
        if (!w.stored.has(id)) v.push(`P5 metadata references missing photo ${id}`);
      }
    } else if (refs && !w.stored.has(refs)) {
      v.push(`P5 metadata references missing item ${refs}`);
    }
    for (const id of final.accepted) if (!w.stored.has(id)) v.push(`P5 accepted id not stored ${id}`);
  }
  // P6: deposit count bound for the scenario
  const minedDeposits = [...w.txs.values()].filter((t) => isDeposit(t) && t.status === "mined").length;
  const bound = (cfg.maxDeposits ?? 1) + (w.partialPostCrash ? 1 : 0);
  if (minedDeposits > bound) v.push(`P6 too many deposits: ${minedDeposits} > ${cfg.maxDeposits ?? 1}`);
  return v;
}

// ---------------------------------------------------------------- scenario runner

function runScenario(cfg, m, crashAt) {
  const w = seedWorld(makeWorld(cfg));
  const ids = { next: 1 };
  const crash = { at: crashAt, count: 0 };
  const sess = { cfg, tag: "s", signSeq: 0 };
  let final = null;
  let sessions = 0;
  // first attempt: one or two tabs
  const tabs = [makeTab("A", m, sess, ids)];
  if (cfg.twoTabs) tabs.push(makeTab("B", m, { cfg, tag: "t", signSeq: 0 }, ids));
  const res = runTabs(w, tabs, crash);
  sessions += 1;
  final = res.find((r) => r.done) ?? res[0];
  if (cfg.freeAfterFirst) {
    w.freeRemaining = 10_000;
    w.freeAdvertised = 10_000;
  }
  // recovery sessions: the user comes back until done (or gives up).
  // The noWait mutant ends the job on a pending deposit instead of waiting
  // with the signed bytes — recovery must not paper over that (P4).
  while (!final.done && sessions < 16 && !m.noWait) {
    for (let i = 0; i < 6; i++) tick(w);
    const t = makeTab(`R${sessions}`, m, sess, ids);
    final = runTabs(w, [t], { at: -1, count: 0 })[0];
    sessions += 1;
  }
  // quiesce: let chain and service settle, then one more resolve-only pass
  for (let i = 0; i < 200; i++) tick(w);
  const tail = makeTab("Z", m, sess, ids, true);
  runTabs(w, [tail], { at: -1, count: 0 });
  for (let i = 0; i < 50; i++) tick(w);
  const tail2 = makeTab("Z2", m, sess, ids, true);
  runTabs(w, [tail2], { at: -1, count: 0 });
  return { violations: checkProperties(w, final, cfg), mutations: crash.count, sessions, partialPostCrash: !!w.partialPostCrash };
}

function countMutations(cfg, m) {
  return runScenario(cfg, m, -1).mutations;
}

const BASE = { serviceConf: 3, serviceLag: 0, credit: "resubmit", initialBalance: 0n, freeBytes: 0 };

const SCENARIOS = [];
for (const chain of ["evm", "svm"]) {
  for (const credit of ["resubmit", "background"]) {
    const b = { ...BASE, chain, credit };
    SCENARIOS.push({ name: `${chain}/${credit}/plain`, ...b });
    SCENARIOS.push({ name: `${chain}/${credit}/service-lag`, ...b, serviceLag: 2 });
    SCENARIOS.push({ name: `${chain}/${credit}/submit-5xx`, ...b, submitFailures: 3 });
    SCENARIOS.push({ name: `${chain}/${credit}/partial-balance`, ...b, initialBalance: 100n });
    SCENARIOS.push({ name: `${chain}/${credit}/enough-balance`, ...b, initialBalance: 10_000n, maxDeposits: 0 });
    SCENARIOS.push({ name: `${chain}/${credit}/reject-then-ok`, ...b, sendEvents: ["reject"] });
    SCENARIOS.push({ name: `${chain}/${credit}/tab-closed-in-prompt`, ...b, sendEvents: ["hold-short"] });
    SCENARIOS.push({ name: `${chain}/${credit}/tab-closed-never-sent`, ...b, sendEvents: ["hold-never"] });
    SCENARIOS.push({ name: `${chain}/${credit}/two-tabs`, ...b, twoTabs: true, maxDeposits: 2 });
    SCENARIOS.push({ name: `${chain}/${credit}/free-after-first`, ...b, freeAfterFirst: true });
    SCENARIOS.push({ name: `${chain}/${credit}/upload-lost-ack`, ...b, uploadFailures: ["after"] });
    SCENARIOS.push({ name: `${chain}/${credit}/upload-lost-ack-dupcharge`, ...b, uploadFailures: ["after"], dupCharges: true });
    SCENARIOS.push({ name: `${chain}/${credit}/upload-net-before`, ...b, uploadFailures: ["before", "before"] });
    SCENARIOS.push({ name: `${chain}/${credit}/free-tier-revoked`, ...b, freeAdvertised: 10_000, freeBytes: 0, maxDeposits: 2 });
    SCENARIOS.push({ name: `${chain}/${credit}/meta-only-free`, ...b, metaOnly: true, freeBytes: 10_000, maxDeposits: 0 });
    SCENARIOS.push({ name: `${chain}/${credit}/slow-service-then-free`, ...b, serviceConf: 30, metaOnly: true, freeAfterFirst: true });
    SCENARIOS.push({ name: `${chain}/${credit}/tab-closed-mid`, ...b, sendEvents: ["hold-mid"] });
    if (chain === "evm") {
      SCENARIOS.push({ name: `${chain}/${credit}/speedup`, ...b, sendEvents: ["speedup"] });
      SCENARIOS.push({ name: `${chain}/${credit}/cancel`, ...b, sendEvents: ["cancel"] });
      SCENARIOS.push({ name: `${chain}/${credit}/cancel-then-reorg`, ...b, sendEvents: ["cancel-reorg"] });
      SCENARIOS.push({ name: `${chain}/${credit}/closed-with-wallet-queued-tx`, ...b, walletQueuedOther: true, sendEvents: ["hold-short"] });
    }
  }
}
// Residual-risk scenario: wallet holds a signed EVM tx and broadcasts it after the abandon window.
const RESIDUAL = [
  { name: "evm/resubmit/tab-closed-late-broadcast(residual)", ...BASE, chain: "evm", credit: "resubmit", sendEvents: ["hold-long"], maxDeposits: 2 },
];

// One list of names for the model and its port: drift fails here, not silently.
for (const [label, got, want] of [
  ["SCENARIOS", SCENARIOS.map((s) => s.name), MODEL_SCENARIO_NAMES],
  ["RESIDUAL", RESIDUAL.map((s) => s.name), RESIDUAL_SCENARIO_NAMES],
]) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${label} differ from storage-automaton-scenario-names.ts`);
  }
}

const MUTANTS = {
  clearOnBalance: "clears the pending record when balance covers the price",
  clearOnSubmitPending: "treats a 'pending' deposit response as accepted (status-class only POST)",
  clearOnNotSeen: "clears the record when the service has not seen the tx yet",
  noIntent: "writes the record only after the wallet returns a tx id",
  noLock: "no cross-tab lock around the deposit critical section",
  resignOnRetry: "re-signs the data item on retry instead of re-posting the same bytes",
  noStatusCheck: "re-posts without asking the service whether it already holds the id",
  intentMatchAny: "EVM intent recovery accepts any tx at a later nonce",
  grossRate: "computes the token amount from the pre-fee rate without a forward quote",
  svmPrematureNotSent: "declares an SVM intent not sent before lastValidBlockHeight passes",
  cancelAtOneConf: "declares an EVM deposit cancelled when the replacing tx has one confirmation",
  noWait: "ends the session on a pending deposit instead of waiting with the signed bytes in hand",
};

function sweep(m, scenarios) {
  let runs = 0;
  let partial = 0;
  const fails = [];
  for (const sc of scenarios) {
    const M = countMutations(sc, m);
    for (let c = 0; c <= M; c++) {
      const r = runScenario(sc, m, c === 0 ? -1 : c);
      runs += 1;
      if (r.partialPostCrash) partial += 1;
      if (r.violations.length) fails.push({ sc: sc.name, crashAt: c, v: r.violations });
    }
  }
  return { runs, fails, partial };
}

function main() {
  const out = [];
  const correct = sweep({}, SCENARIOS);
  out.push(`design: ${SCENARIOS.length} scenarios, ${correct.runs} runs (crash after every mutation), ${correct.fails.length} failing; ${correct.partial} runs crashed between POSTs (photos re-signed free under a new throwaway key; earlier items stay unreferenced, bounded)`);
  for (const f of correct.fails.slice(0, 20)) out.push(`  FAIL ${f.sc} crash@${f.crashAt}: ${f.v.join("; ")}`);
  const residual = sweep({}, RESIDUAL);
  out.push(`residual: ${residual.runs} runs, ${residual.fails.length} failing`);
  const resKinds = new Set(residual.fails.flatMap((f) => f.v.map((x) => x.slice(0, 2))));
  out.push(`  residual violation kinds: ${[...resKinds].join(",") || "none"}`);
  for (const f of residual.fails.slice(0, 3)) out.push(`  ${f.sc} crash@${f.crashAt}: ${f.v.join("; ")}`);
  let killed = 0;
  for (const [name, desc] of Object.entries(MUTANTS)) {
    const r = sweep({ [name]: true }, SCENARIOS);
    const kinds = new Set(r.fails.flatMap((f) => f.v.map((x) => x.slice(0, 2))));
    const ok = r.fails.length > 0;
    if (ok) killed += 1;
    out.push(`mutant ${name}: ${ok ? "KILLED" : "SURVIVED"} (${r.fails.length}/${r.runs} runs red; ${[...kinds].join(",")}) — ${desc}`);
    if (ok) out.push(`    e.g. ${r.fails[0].sc} crash@${r.fails[0].crashAt}: ${r.fails[0].v[0]}`);
  }
  out.push(`mutants killed: ${killed}/${Object.keys(MUTANTS).length}`);
  console.log(out.join("\n"));
  if (correct.fails.length || killed !== Object.keys(MUTANTS).length) process.exitCode = 1;
}

main();
