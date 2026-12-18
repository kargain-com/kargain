# R — Commercial RPC incidents and eRPC cutover (15–18 Dec 2026)

**Status: RECORDED** (2026-12-18). Causes addressed by ADR 0022 / #145 cutover and #138 (deploy owns eRPC). Choosing a long-term RPC provisioning model remains out of scope.

Related: [ADR 0022](../../adr/0022-erpc-proxy-ponder-rpc.md) · [ADR 0016](../../adr/0016-one-writer-schema-per-indexing-identity.md) · [indexer OPERATIONS § RPC](../../indexer/OPERATIONS.md) · [#138](https://github.com/kargain-com/kargain/issues/138) · [#145](https://github.com/kargain-com/kargain/issues/145) / [PR #152](https://github.com/kargain-com/kargain/pull/152)

## Timeline

| When | What |
|------|------|
| **15 Dec** | Ponder had marked Ethereum Sepolia cache intervals as covered through block **13 699 954**, above the chain tip. The maintainer trimmed those intervals to **12 300 000** before a deploy passed. The same day, Ethereum Sepolia moved onto the **same Tenderly gateway** as Base Sepolia — both commercial chains then shared one daily protected budget. |
| **16 Dec** | The protected gateway’s daily **byte egress** budget for the client address is spent (`x-tdly-egress-remaining: 0`). Tip and history share the same gateway quota. The writer hits 429s, retries, exits 75; Compose restarts. By evening the writer had restarted **324** times since the 15 Dec recreate. **Recovery:** Ethereum Sepolia moved to a **keyless primary** with a **100-block** getLogs window. |
| **17 Dec** | Keyless thirdweb paths hit capacity / UA limits (later removed from the production eRPC table). ADR 0022 records tip rate ≈ 3600 req/h per chain and the protected-budget traffic shape. |
| **18 Dec** | eRPC production cutover (#145 / PR #152) merges: writer URLs come from git (`erpc-writer-transport`); leftover `PONDER_RPC_URLS_*` / `PONDER_GETLOGS_BLOCK_RANGE_*` are refused. First cutover deploy **attempt 1** refuses with `deploy_preflight … verdict=unreachable` because `erpc` was not running — preflight runs in `ponder-deploy`, which did not start or wait on `erpc`. Maintainer starts `erpc` by hand. Attempt 2 named `history_pruned` while the real cause was a spent protected budget (eRPC fell through to a head-only primary). **Attempt 3** ran after the gateway’s **daily reset** and succeeded (`switch=ready`). |

## Causes (named)

1. **Cache coverage above tip (15 Dec).** Ethereum Sepolia intervals were marked covered past the tip; a hand trim unblocked indexing. Moving Eth Sepolia onto the Base Sepolia Tenderly gateway put both chains on one daily budget.
2. **Unprotected tip on a byte-budgeted history peer (16 Dec).** Writer tip used full-tx `eth_getBlockByNumber(..., true)` against the same gateway that holds history. ADR 0022 §d keeps tip on primaries and protected peers on a tight request budget with no tip room. Recovery: keyless primary + 100-block window for Eth Sepolia.
3. **Deploy did not own eRPC (18 Dec).** Writer `outcome=unchanged` never started or recreated `erpc`. Config mounts sit outside the writer executable fingerprint, so an upstream-table-only change left the running proxy on the old table. Preflight could run while `erpc` was absent → `unreachable`.
4. **Misnamed preflight refusal (18 Dec).** End-to-end probe reported `history_pruned` when eRPC’s causes included upstream budget exhaustion. #138 adds refusing verdict `budget_exhausted` when eRPC causes name rate-limit / budget rules, keeping ADR 0013 `rate_limited` for tip-contention without those causes.

## Recovery (18 Dec)

- Start Compose `erpc` so commercial networks answer `/healthcheck`.
- Re-run the cutover deploy after the gateway daily reset (attempt 3) until `switch=ready` / writer tip healthy.
- Follow-up product change: deploy automaton ensures / recreates `erpc` by configuration identity **before** writer preflight (#138); writer unchanged never skips an eRPC change; rollback also ensures eRPC.

## What this record does not contain

No hosts, IPs, users, or server filesystem paths. Provider hostnames appear only as already recorded in ADR 0022 Context.
