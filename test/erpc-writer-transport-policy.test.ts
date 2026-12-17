/**
 * Policy: writer-facing eRPC transport facts are owned once
 * (lib/architecture/erpc-writer-transport.ts). Upstream lists stay out.
 * Chain-set agreement with commercialEip155Ids is tested here — not imported
 * into the eRPC bundle.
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
  commercialErpcOwnedChainIds,
  commercialErpcRpcUrl,
} from "../lib/architecture/erpc-writer-transport.ts";
import { extractStaticImportSpecifiers } from "../scripts/lib/static-import-specifiers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "lib/architecture/erpc-writer-transport.ts");
const CONFIG_DIR = path.join(ROOT, "scripts/erpc-adr-evidence/config");

describe("eRPC writer-transport policy (ADR 0022)", () => {
  it("URL and range for every owned chain; shape is internal eRPC path", () => {
    assert.equal(ERPC_COMPOSE_SERVICE, "erpc");
    assert.equal(ERPC_HTTP_PORT, 4000);
    assert.equal(ERPC_PROJECT_ID, "main");
    for (const id of commercialErpcOwnedChainIds()) {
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

  it("owned chain set matches commercialEip155Ids (registry agreement)", () => {
    const owned = commercialErpcOwnedChainIds();
    const registry = [...commercialEip155Ids()].sort((a, b) => a - b);
    assert.deepEqual(
      owned,
      registry,
      "erpc-writer-transport chain set must match commercialEip155Ids()",
    );
  });

  it("owner source does not mention upstream hosts, floors, or budgets", () => {
    const src = readFileSync(OWNER, "utf8");
    assert.doesNotMatch(src, /tenderly|drpc|publicnode|blockAvailability/i);
    assert.doesNotMatch(src, /scoreMultipliers|rateLimitBudget|maxCount/);
    assert.doesNotMatch(src, /postgres|connectionUri|password/i);
  });

  it("owner is data-only: no static imports (including commercial-active)", () => {
    const src = readFileSync(OWNER, "utf8");
    const specs = extractStaticImportSpecifiers(src);
    assert.deepEqual(specs, []);
    assert.doesNotMatch(src, /from\s+["'][^"']*commercial-active/);
  });

  it("evidence profiles use the production builder; ranges come from this owner", () => {
    const expected = commercialErpcGetLogsMaxAllowedRange(84532);
    assert.equal(expected, 10_000);
    const builder = readFileSync(
      path.join(ROOT, "lib/architecture/erpc-upstream-config.ts"),
      "utf8",
    );
    assert.match(builder, /commercialErpcGetLogsMaxAllowedRange/);
    assert.match(builder, /getLogsMaxAllowedRange/);
    const profiles = readdirSync(CONFIG_DIR).filter(
      (f) => f.endsWith(".ts") && f !== "harness-tables.ts",
    );
    assert.ok(profiles.includes("design.ts"));
    for (const f of profiles) {
      const src = readFileSync(path.join(CONFIG_DIR, f), "utf8");
      assert.match(src, /export default/, `${f} default-exports config`);
      assert.match(
        src,
        /from ["']\.\.\/\.\.\/\.\.\/lib\/architecture\/erpc-upstream-config["']/,
        `${f} uses production builder`,
      );
      assert.match(src, /buildErpcConfig/, `${f} calls buildErpcConfig`);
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
    assert.throws(() => commercialErpcRpcUrl(1), /not in the erpc-writer-transport/);
    assert.throws(
      () => commercialErpcGetLogsMaxAllowedRange(1),
      /no range/,
    );
  });
});
