/**
 * Script-owned provider canary: LayerZero read-only pathway wiring and live
 * metadata. Lives under `scripts/` because it reads the metadata snapshot tooling
 * and `lib/` must not import `scripts/`; its verdict is the pure one in the
 * canary library.
 *
 * Its import graph never loads `bridge-wire.ts` or dotenv: pathways come from
 * the bridge owner (hub, spokes and EIDs of `bridge-config`), gateways from the
 * commercial registry, RPC clients from their `lib/` owner, and the §7.6 asserts
 * from the one read-only verifier `layerzero-wire-readonly.ts` that the wire
 * tool also runs. Read-only; no key and no environment variable of its own.
 */

import type { Abi } from "viem";

import type { CanaryResult } from "../../lib/architecture/provider-canaries/types.js";
import {
  verdictLayerZeroWire,
  type LayerZeroWireObservation,
} from "../../lib/architecture/provider-canaries/verdicts.js";
import { KarPassportBridgeGatewayAbi } from "../../lib/contracts/abis.generated.js";
import {
  BRIDGE_HUB_CHAIN_ID,
  commercialSpokeChainIds,
  EID_BY_CHAIN,
} from "../../lib/web3/bridge/bridge-config.js";
import { commercialEip155Ids } from "../../lib/web3/commercial-active.js";
import { bridgeGatewayAddress } from "../../lib/web3/deployment-addresses.js";
import { getPublicClient } from "../../lib/web3/public-client.js";
import {
  buildSnapshotFromMetadata,
  fetchLayerZeroMetadata,
  loadLayerZeroMetadataSnapshot,
  readCommittedSnapshotFile,
} from "./layerzero-metadata.js";
import { assertReciprocalPeers } from "./layerzero-pathway.js";
import {
  assertPathwaySideReadOnly,
  loadEndpointMessageLibAbi,
} from "./layerzero-wire-readonly.js";

function eidOf(chainId: number): number {
  const eid = EID_BY_CHAIN[chainId];
  if (eid == null) throw new Error(`bridge-config has no EID for chain ${chainId}`);
  return eid;
}

/** §7.6 errors of every hub↔spoke pathway the bridge owner defines. */
async function wireErrors(): Promise<string[]> {
  const snapshot = loadLayerZeroMetadataSnapshot();
  const endpointAbi: Abi = loadEndpointMessageLibAbi();
  const oappAbi = KarPassportBridgeGatewayAbi as Abi;
  const chains = commercialEip155Ids();
  const hubChain = chains.find((id) => id === BRIDGE_HUB_CHAIN_ID);
  if (hubChain == null) throw new Error("bridge hub chain is not an EVM commercial stack");
  const spokeIds = commercialSpokeChainIds();
  const spokeChains = chains.filter((id) => spokeIds.includes(id));
  if (spokeChains.length === 0) throw new Error("bridge has no EVM spoke chain");

  const hubEid = eidOf(hubChain);
  const hubOApp = bridgeGatewayAddress(hubChain);
  const errors: string[] = [];
  for (const spokeChain of spokeChains) {
    const spokeEid = eidOf(spokeChain);
    const spokeOApp = bridgeGatewayAddress(spokeChain);
    errors.push(...assertReciprocalPeers({ hubEid, spokeEid, hubOApp, spokeOApp }));
    errors.push(
      ...(await assertPathwaySideReadOnly({
        snapshot,
        label: `HUB ${hubChain} (EID ${hubEid})`,
        localEid: hubEid,
        remoteEid: spokeEid,
        oapp: hubOApp,
        remoteOApp: spokeOApp,
        publicClient: getPublicClient(hubChain),
        oappAbi,
        endpointAbi,
      })),
      ...(await assertPathwaySideReadOnly({
        snapshot,
        label: `SPOKE ${spokeChain} (EID ${spokeEid})`,
        localEid: spokeEid,
        remoteEid: hubEid,
        oapp: spokeOApp,
        remoteOApp: hubOApp,
        publicClient: getPublicClient(spokeChain),
        oappAbi,
        endpointAbi,
      })),
    );
  }
  return errors;
}

async function metadataError(nowMs: number): Promise<string | null> {
  try {
    const raw = await fetchLayerZeroMetadata();
    const committed = readCommittedSnapshotFile();
    buildSnapshotFromMetadata(
      raw,
      new Date(nowMs).toISOString(),
      committed ?? undefined,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function runLayerZeroWireCanary(
  nowMs: number = Date.now(),
): Promise<CanaryResult[]> {
  let observation: LayerZeroWireObservation;
  try {
    observation = {
      kind: "ran",
      wireErrors: await wireErrors(),
      metadataError: await metadataError(nowMs),
    };
  } catch (err) {
    observation = {
      kind: "threw",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  return [
    {
      canary: "layerzero-wire",
      check: "layerzero-wire",
      subject: "bridge:wire:read-only",
      findings: verdictLayerZeroWire({ observation }),
    },
  ];
}
