/**
 * eRPC deploy health wait (#138).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { waitErpcHealthy } from "../scripts/lib/erpc-deploy-health.ts";

describe("waitErpcHealthy", () => {
  it("ok when every commercial chain returns 200", async () => {
    const result = await waitErpcHealthy({
      chainIds: [84532, 11155111],
      timeoutMs: 1_000,
      attemptTimeoutMs: 100,
      sleep: async () => undefined,
      fetch: async () => new Response("OK", { status: 200 }),
    });
    assert.deepEqual(result, { ok: true });
  });

  it("refuses with erpc_unhealthy when a chain returns non-200", async () => {
    const result = await waitErpcHealthy({
      chainIds: [84532],
      timeoutMs: 50,
      attemptTimeoutMs: 20,
      now: (() => {
        let t = 0;
        return () => {
          t += 30;
          return t;
        };
      })(),
      sleep: async () => undefined,
      fetch: async () => new Response("no", { status: 502 }),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, /erpc_unhealthy|erpc_health_timeout/);
    }
  });

  it("refuses with erpc_unreachable when fetch throws", async () => {
    const result = await waitErpcHealthy({
      chainIds: [84532],
      timeoutMs: 50,
      attemptTimeoutMs: 20,
      now: (() => {
        let t = 0;
        return () => {
          t += 30;
          return t;
        };
      })(),
      sleep: async () => undefined,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, /erpc_unreachable|erpc_health_timeout/);
    }
  });
});
