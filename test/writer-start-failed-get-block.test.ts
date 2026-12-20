/**
 * Writer-start failed-request measurement (#169 review): the gate counts
 * `erpc_network_failed_request_total`, not labels that metric does not carry.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  measureFailedGetBlockByNumber,
} from "../scripts/lib/writer-start-failed-get-block.ts";

const UPSTREAM_ONLY = `
# HELP erpc_upstream_request_total Total number of actual requests to upstreams.
# TYPE erpc_upstream_request_total counter
erpc_upstream_request_total{project="main",vendor="tenderly",network="evm:84532",upstream="84532-tenderly",category="eth_getBlockByNumber",attempt="1",composite="none",finality="finalized",user="n/a",agent_name="nodejs"} 4
`;

const FAILED_BASE = `
# HELP erpc_network_failed_request_total Total number of failed requests for a network.
# TYPE erpc_network_failed_request_total counter
erpc_network_failed_request_total{project="main",network="evm:84532",category="eth_getBlockByNumber",attempt="1",error="ErrUpstreamsExhausted",severity="error",finality="finalized",user="n/a",agent_name="nodejs"} 3
erpc_network_failed_request_total{project="main",network="evm:11155111",category="eth_getLogs",attempt="1",error="ErrUpstreamsExhausted",severity="error",finality="finalized",user="n/a",agent_name="nodejs"} 9
`;

describe("writer-start failed eth_getBlockByNumber count", () => {
  it("does not treat upstream_request_total as a failed-request measurement", () => {
    const measured = measureFailedGetBlockByNumber(UPSTREAM_ONLY);
    assert.equal(measured.kind, "counted");
    if (measured.kind !== "counted") return;
    assert.equal(measured.total, 0);
  });

  it("counts category=eth_getBlockByNumber on erpc_network_failed_request_total", () => {
    const measured = measureFailedGetBlockByNumber(
      `${UPSTREAM_ONLY}\n${FAILED_BASE}`,
    );
    assert.equal(measured.kind, "counted");
    if (measured.kind !== "counted") return;
    assert.equal(
      measured.byNetwork.find((row) => row.network === "evm:84532")?.count,
      3,
    );
    assert.equal(
      measured.byNetwork.find((row) => row.network === "evm:11155111")?.count,
      0,
    );
    assert.equal(measured.total, 3);
  });

  it("names an empty scrape instead of printing zero", () => {
    const measured = measureFailedGetBlockByNumber("");
    assert.deepEqual(measured, {
      kind: "unmeasured",
      reason: "empty_metrics_scrape",
    });
  });
});
