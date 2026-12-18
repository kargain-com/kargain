/**
 * `formatPonderConfigReport` — transport through erpc-writer-transport; no URLs.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatPonderConfigReport } from "../scripts/lib/ponder-config-report.ts";

describe("ponder-config-report", () => {
  it("commercial chains report owned eRPC transport; output has no ://", () => {
    const { lines, ok } = formatPonderConfigReport();
    const text = lines.join("\n");
    assert.equal(ok, true);
    assert.equal(text.includes("://"), false);
    assert.match(text, /erpc transport: owned \(getLogs window \d+\)/);
    assert.match(text, /erpc-writer-transport/);
    assert.doesNotMatch(text, /PONDER_RPC_URLS_/);
    assert.doesNotMatch(text, /PONDER_GETLOGS_BLOCK_RANGE_/);
    assert.doesNotMatch(text, /NEXT_PUBLIC_RPC_BY_CHAIN/);
  });
});
