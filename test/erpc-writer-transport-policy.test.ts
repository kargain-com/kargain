/**
 * Policy: writer-facing eRPC transport facts are owned once
 * (lib/architecture/erpc-writer-transport.ts). Upstream lists stay out.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
const CONFIG_DIR = path.join(ROOT, "scripts/erpc-adr-evidence/config");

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

  it("owner and commercial-active use relative imports (eRPC esbuild has no @/)", () => {
    const owner = readFileSync(OWNER, "utf8");
    assert.match(owner, /from ["']\.\.\/web3\/commercial-active["']/);
    assert.doesNotMatch(owner, /from ["']@\//);
    const registry = readFileSync(
      path.join(ROOT, "lib/web3/commercial-active.ts"),
      "utf8",
    );
    assert.doesNotMatch(registry, /from ["']@\//);
  });

  it("evidence TypeScript configs import getLogsMaxAllowedRange from the owner", () => {
    const shared = readFileSync(path.join(CONFIG_DIR, "shared.ts"), "utf8");
    assert.match(shared, /commercialErpcGetLogsMaxAllowedRange/);
    assert.match(shared, /getLogsMaxAllowedRange: RANGE/);
    const expected = commercialErpcGetLogsMaxAllowedRange(84532);
    assert.equal(expected, 10_000);
    const profiles = readdirSync(CONFIG_DIR).filter(
      (f) => f.endsWith(".ts") && f !== "shared.ts",
    );
    assert.ok(profiles.includes("design.ts"));
    for (const f of profiles) {
      const src = readFileSync(path.join(CONFIG_DIR, f), "utf8");
      assert.match(src, /export default/, `${f} default-exports config`);
      assert.match(src, /from ["']\.\/shared["']/, `${f} uses shared builder`);
    }
    assert.doesNotMatch(
      readFileSync(
        path.join(ROOT, "scripts/erpc-adr-evidence/docker-compose.yml"),
        "utf8",
      ),
      /erpc\.yaml|render-config/,
    );
  });

  it("unknown chain id refuses rather than inventing a URL", () => {
    assert.throws(() => commercialErpcRpcUrl(1), /not a commercial/);
    assert.throws(
      () => commercialErpcGetLogsMaxAllowedRange(1),
      /no range/,
    );
  });
});
