import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  arUriToHttp,
  arweaveGatewayForNamespace,
  gatewayUrlsForMedia,
  readGatewaysForNamespace,
  serviceIdForNamespace,
} from "../lib/storage/ar-gateway.ts";
import { contentImageRemoteHosts } from "../lib/storage/next-image-config.ts";
import { parseMediaReference } from "../lib/storage/media-reference.ts";
import {
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageServiceRow,
} from "../lib/storage/storage-service-rows.ts";

const TX = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
const SANDBOX_GATEWAY = storageServiceRow("turbo-ario-sandbox").readGateways[0]!.replace(
  /\/$/,
  "",
);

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
      assert.deepEqual(gatewayUrlsForMedia(parseMediaReference(`ar://${TX}`, namespace)), [
        `${SANDBOX_GATEWAY}/${TX}`,
      ]);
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

  it("a set env override changes neither gateways nor next/image hosts", () => {
    clearOverrides();
    const beforeGateways = readGatewaysForNamespace(84532);
    const beforeHosts = contentImageRemoteHosts({});

    process.env.NEXT_PUBLIC_ARWEAVE_GATEWAY = "https://custom.example/gateway/";
    process.env.ARWEAVE_GATEWAY = "https://other.example/gateway/";

    assert.deepEqual(readGatewaysForNamespace(84532), beforeGateways);
    assert.equal(arUriToHttp(`ar://${TX}`, 84532), `${SANDBOX_GATEWAY}/${TX}`);
    assert.deepEqual(contentImageRemoteHosts(process.env), beforeHosts);
    assert.ok(!contentImageRemoteHosts(process.env).includes("custom.example"));
    assert.ok(!contentImageRemoteHosts(process.env).includes("other.example"));
  });
});
