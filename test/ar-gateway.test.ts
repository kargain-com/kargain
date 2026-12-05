import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  arUriToHttp,
  arweaveGatewayForNamespace,
  readGatewaysForNamespace,
  serviceIdForNamespace,
} from "../lib/storage/ar-gateway.ts";
import {
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageServiceRow,
} from "../lib/storage/storage-service-rows.ts";

const TX = "FUxumruhy44a2RRToEgpKrZ9J1Xv2VecKJXWzuRk6wC3";
const SANDBOX_GATEWAY = storageServiceRow("turbo-ario-sandbox").readGateways[0];

const OVERRIDE_KEYS = ["NEXT_PUBLIC_ARWEAVE_GATEWAY", "ARWEAVE_GATEWAY"] as const;
const saved = new Map<string, string | undefined>(
  OVERRIDE_KEYS.map((k) => [k, process.env[k]]),
);

function clearOverrides(): void {
  for (const k of OVERRIDE_KEYS) delete process.env[k];
}

afterEach(() => {
  for (const k of OVERRIDE_KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("ar-gateway", () => {
  it("reads through the service row of each testnet namespace", () => {
    clearOverrides();
    for (const namespace of [84532, 11155111, STORAGE_SOLANA_DEVNET_NAMESPACE]) {
      assert.equal(serviceIdForNamespace(namespace), "turbo-ario-sandbox");
      assert.equal(arweaveGatewayForNamespace(namespace), SANDBOX_GATEWAY);
      assert.equal(arUriToHttp(`ar://${TX}`, namespace), `${SANDBOX_GATEWAY}/${TX}`);
    }
  });

  it("has no gateway for a namespace without a storage row", () => {
    clearOverrides();
    assert.equal(serviceIdForNamespace(8453), null);
    assert.deepEqual(readGatewaysForNamespace(8453), []);
    assert.equal(arUriToHttp(`ar://${TX}`, 8453), null);
  });

  it("ignores non-ar URIs", () => {
    clearOverrides();
    assert.equal(arUriToHttp("https://example.invalid/x", 84532), null);
  });

  it("env override wins; empty trimmed public env does not hide ARWEAVE_GATEWAY", () => {
    clearOverrides();
    process.env.NEXT_PUBLIC_ARWEAVE_GATEWAY = "   ";
    process.env.ARWEAVE_GATEWAY = "https://gateway.example.invalid/";
    assert.equal(
      arUriToHttp(`ar://${TX}`, 84532),
      `https://gateway.example.invalid/${TX}`,
    );
  });
});
