/**
 * Planted cases for the shared §7.6 read-only verifier: a failed contract read
 * must be reported as a read failure, never as configuration drift.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, type Abi, type Address, type PublicClient } from "viem";

import { EID_HUB, EID_SPOKE, loadLayerZeroMetadataSnapshot } from "../scripts/lib/layerzero-metadata.js";
import {
  assertPathwaySideReadOnly,
  loadEndpointMessageLibAbi,
} from "../scripts/lib/layerzero-wire-readonly.js";
import { KarPassportBridgeGatewayAbi } from "../lib/contracts/abis.generated.js";

const OAPP = getAddress("0x00000000000000000000000000000000000000a1");
const REMOTE = getAddress("0x00000000000000000000000000000000000000b2");

function clientRejectingGetConfig(): PublicClient {
  return {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "getConfig") {
        throw new Error("RPC timeout planted");
      }
      if (functionName === "peers") {
        return `0x${"00".repeat(32)}` as `0x${string}`;
      }
      if (functionName === "getSendLibrary") {
        return getAddress("0x00000000000000000000000000000000000000c3");
      }
      if (functionName === "isDefaultSendLibrary") {
        return false;
      }
      if (functionName === "getReceiveLibrary") {
        return [getAddress("0x00000000000000000000000000000000000000d4"), false] as const;
      }
      if (functionName === "enforcedOptions") {
        return "0x" as `0x${string}`;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
  } as unknown as PublicClient;
}

describe("assertPathwaySideReadOnly — read failures", () => {
  it("a failing getConfig read is a read failure, not snapshot drift", async () => {
    const snapshot = loadLayerZeroMetadataSnapshot();
    const errors = await assertPathwaySideReadOnly({
      snapshot,
      label: "HUB planted",
      localEid: EID_HUB,
      remoteEid: EID_SPOKE,
      oapp: OAPP,
      remoteOApp: REMOTE,
      publicClient: clientRejectingGetConfig(),
      oappAbi: KarPassportBridgeGatewayAbi as Abi,
      endpointAbi: loadEndpointMessageLibAbi(),
    });
    assert.ok(errors.length > 0, "expected at least one error");
    for (const e of errors) {
      if (e.includes("getConfig")) {
        assert.match(e, /read failed: getConfig/);
        assert.doesNotMatch(e, /not pinned to snapshot/);
      }
    }
    assert.ok(
      errors.some((e) => /read failed: getConfig/.test(e)),
      `expected a getConfig read-failure among: ${errors.join(" | ")}`,
    );
    assert.ok(
      !errors.some((e) => /not pinned to snapshot/.test(e)),
      `drift sentence must not appear on a read failure: ${errors.join(" | ")}`,
    );
  });
});
