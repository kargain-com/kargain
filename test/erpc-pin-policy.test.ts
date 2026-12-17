/**
 * Policy: eRPC image pin (ADR 0022) is owned once in lib/architecture/erpc-pin.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ERPC_IMAGE_DIGEST,
  ERPC_IMAGE_REPOSITORY,
  ERPC_LICENSE_SPDX,
  ERPC_VERSION,
  erpcImageRef,
  erpcImageTagRef,
} from "../lib/architecture/erpc-pin.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("eRPC pin policy (ADR 0022)", () => {
  it("pin shape: version, digest, Apache-2.0, ghcr repository", () => {
    assert.equal(ERPC_VERSION, "0.6.0");
    assert.equal(ERPC_LICENSE_SPDX, "Apache-2.0");
    assert.equal(ERPC_IMAGE_REPOSITORY, "ghcr.io/erpc/erpc");
    assert.match(ERPC_IMAGE_DIGEST, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      erpcImageRef(),
      `${ERPC_IMAGE_REPOSITORY}@${ERPC_IMAGE_DIGEST}`,
    );
    assert.equal(
      erpcImageTagRef(),
      `${ERPC_IMAGE_REPOSITORY}:${ERPC_VERSION}`,
    );
  });

  it("evidence compose reads ERPC_IMAGE; harness owns kargain-erpc-adr; no Postgres", () => {
    const compose = readFileSync(
      path.join(ROOT, "scripts/erpc-adr-evidence/docker-compose.yml"),
      "utf8",
    );
    assert.match(compose, /ERPC_IMAGE/);
    assert.match(compose, /kargain-erpc-adr/);
    assert.doesNotMatch(compose, /postgres/i);
    const harness = readFileSync(
      path.join(ROOT, "scripts/erpc-adr-evidence.sh"),
      "utf8",
    );
    assert.match(harness, /erpcImageRef/);
    assert.match(harness, /kargain-erpc-adr/);
    assert.match(harness, /COMPOSE\[@\]\}" down -v/);
    assert.doesNotMatch(harness, /POSTGRES_IMAGE/);
  });

  it("planted floating tag without digest is red against pin owner", () => {
    const planted = "ghcr.io/erpc/erpc:0.6.0";
    assert.notEqual(planted, erpcImageRef());
    assert.match(erpcImageRef(), /@sha256:/);
  });
});
