/**
 * Policy: writer-facing eRPC transport facts are owned once
 * (lib/architecture/erpc-writer-transport.ts). Upstream lists stay out.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { commercialEip155Ids } from "../lib/web3/commercial-active.ts";
import {
  ERPC_COMPOSE_SERVICE,
  ERPC_HTTP_PORT,
  ERPC_PROJECT_ID,
  commercialErpcGetLogsMaxAllowedRange,
  commercialErpcRpcUrl,
} from "../lib/architecture/erpc-writer-transport.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "lib/architecture/erpc-writer-transport.ts");

describe("eRPC writer-transport policy (ADR 0022)", () => {
  it("URL and range for every commercial EVM chain; shape is internal eRPC path", () => {
    assert.equal(ERPC_COMPOSE_SERVICE, "erpc");
    assert.equal(ERPC_HTTP_PORT, 4000);
    assert.equal(ERPC_PROJECT_ID, "main");
    for (const id of commercialEip155Ids()) {
      const url = commercialErpcRpcUrl(id);
      assert.equal(
        url,
        `http://erpc:4000/main/evm/${id}`,
        `url for ${id}`,
      );
      const range = commercialErpcGetLogsMaxAllowedRange(id);
      assert.ok(range > 0 && Number.isInteger(range), `range for ${id}`);
    }
  });

  it("owner source does not mention upstream hosts, floors, or budgets", () => {
    const src = readFileSync(OWNER, "utf8");
    assert.doesNotMatch(src, /tenderly|drpc|publicnode|blockAvailability/i);
    assert.doesNotMatch(src, /scoreMultipliers|rateLimitBudget|maxCount/);
    assert.doesNotMatch(src, /postgres|connectionUri|password/i);
  });

  it("evidence renderer injects getLogsMaxAllowedRange from the owner", () => {
    const render = readFileSync(
      path.join(ROOT, "scripts/erpc-adr-evidence/render-config.ts"),
      "utf8",
    );
    assert.match(render, /commercialErpcGetLogsMaxAllowedRange/);
    assert.match(render, /getLogsMaxAllowedRange: \$\{RANGE\}/);
    const expected = commercialErpcGetLogsMaxAllowedRange(84532);
    assert.equal(expected, 10_000);
  });

  it("unknown chain id refuses rather than inventing a URL", () => {
    assert.throws(() => commercialErpcRpcUrl(1), /not a commercial/);
    assert.throws(
      () => commercialErpcGetLogsMaxAllowedRange(1),
      /no range/,
    );
  });
});
