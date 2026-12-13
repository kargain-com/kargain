/**
 * Script-owned provider canary: LayerZero read-only pathway wiring and live
 * metadata. Lives under `scripts/` because it reads the metadata snapshot tooling
 * and `lib/` must not import `scripts/`; its verdict is the pure one in the
 * canary library.
 *
 * Its import graph never loads `bridge-wire.ts` or dotenv: gateways come from the
 * commercial registry, RPC URLs from their `lib/` owner, and the §7.6 asserts
 * from `layerzero-pathway.ts`. Read-only; no key and no environment variable.
 */

import { createRequire } from "node:module";
import {
  createPublicClient,
  decodeAbiParameters,
  getAddress,
  http,
  isHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { baseSepolia, sepolia } from "viem/chains";

import type { CanaryResult } from "../../lib/architecture/provider-canaries/types.js";
import {
  verdictLayerZeroWire,
  type LayerZeroWireObservation,
} from "../../lib/architecture/provider-canaries/verdicts.js";
import { KarPassportBridgeGatewayAbi } from "../../lib/contracts/abis.generated.js";
import { bridgeGatewayAddress } from "../../lib/web3/deployment-addresses.js";
import {
  ETHEREUM_SEPOLIA_CHAIN_ID,
  ETHEREUM_SEPOLIA_PUBLIC_RPC,
  SEPOLIA_CHAIN_ID,
  SEPOLIA_PUBLIC_RPC,
} from "../../lib/web3/sepolia-addresses.js";
import {
  buildSnapshotFromMetadata,
  EID_HUB,
  EID_SPOKE,
  fetchLayerZeroMetadata,
  loadLayerZeroMetadataSnapshot,
  readCommittedSnapshotFile,
  type LayerZeroMetadataSnapshot,
} from "./layerzero-metadata.js";
import {
  assertLibrariesPinned,
  assertNoDeadDvnInRequired,
  assertReciprocalPeers,
  assertRequiredDvnCount,
  buildEnforcedOptions,
  buildExecutorConfig,
  buildUlnConfig,
  CONFIG_TYPE_EXECUTOR,
  CONFIG_TYPE_ULN,
  encodeExecutorConfig,
  encodeUlnConfig,
  peerToBytes32,
  requireEvmChain,
  requiredDvnsForPathway,
  ulnConfirmationsForDirection,
} from "./layerzero-pathway.js";

const require = createRequire(import.meta.url);

function loadEndpointAbi(): Abi {
  const json = require(
    "@layerzerolabs/lz-evm-protocol-v2/artifacts/contracts/interfaces/IMessageLibManager.sol/IMessageLibManager.json",
  ) as { abi: Abi };
  return json.abi;
}

type Side = {
  label: string;
  localEid: number;
  remoteEid: number;
  oapp: Address;
  remoteOApp: Address;
  client: PublicClient;
};

function decodeRequiredDvns(config: Hex): { count: number; required: Address[] } {
  const [decoded] = decodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "confirmations", type: "uint64" },
          { name: "requiredDVNCount", type: "uint8" },
          { name: "optionalDVNCount", type: "uint8" },
          { name: "optionalDVNThreshold", type: "uint8" },
          { name: "requiredDVNs", type: "address[]" },
          { name: "optionalDVNs", type: "address[]" },
        ],
      },
    ],
    config,
  );
  return {
    count: Number(decoded.requiredDVNCount),
    required: decoded.requiredDVNs.map((a) => getAddress(a)),
  };
}

function sameHex(a: Hex, b: Hex): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Read-only counterpart of the wire tool's per-side §7.6 assertions. */
async function sideErrors(
  side: Side,
  snapshot: LayerZeroMetadataSnapshot,
  endpointAbi: Abi,
): Promise<string[]> {
  const errors: string[] = [];
  const fail = (message: string): void => {
    errors.push(`${side.label}: ${message}`);
  };
  const chain = requireEvmChain(snapshot, side.localEid);
  const endpoint = getAddress(chain.endpointV2);
  const { client, oapp, remoteEid } = side;
  const read = <T>(
    address: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[],
  ): Promise<T> =>
    client.readContract({ address, abi, functionName, args }) as Promise<T>;

  const uln = buildUlnConfig({
    confirmations: ulnConfirmationsForDirection(snapshot, side.localEid, remoteEid),
    requiredDVNs: requiredDvnsForPathway(snapshot, side.localEid, remoteEid),
  });
  const expectedUln = encodeUlnConfig(uln);
  const expectedExecutor = encodeExecutorConfig(buildExecutorConfig(chain.executor));

  const peer = await read<Hex>(
    oapp,
    KarPassportBridgeGatewayAbi as Abi,
    "peers",
    [remoteEid],
  );
  const expectedPeer = peerToBytes32(remoteEid, side.remoteOApp);
  if (!sameHex(peer, expectedPeer)) {
    fail(`peer for eid ${remoteEid} not set (got ${peer})`);
  }

  const sendLibrary = getAddress(
    await read<Address>(endpoint, endpointAbi, "getSendLibrary", [oapp, remoteEid]),
  );
  const isDefaultSend = await read<boolean>(endpoint, endpointAbi, "isDefaultSendLibrary", [
    oapp,
    remoteEid,
  ]);
  const [receiveRaw, isDefaultReceive] = await read<[Address, boolean]>(
    endpoint,
    endpointAbi,
    "getReceiveLibrary",
    [oapp, remoteEid],
  );
  const receiveLibrary = getAddress(receiveRaw);
  errors.push(
    ...assertLibrariesPinned(chain, {
      sendLibrary,
      receiveLibrary,
      isDefaultSend,
      isDefaultReceive,
    }).map((e) => `${side.label}: ${e}`),
  );

  const config = (lib: Address, type: number): Promise<Hex> =>
    read<Hex>(endpoint, endpointAbi, "getConfig", [oapp, lib, remoteEid, type]);
  const sendUln = await config(sendLibrary, CONFIG_TYPE_ULN);
  const sendExecutor = await config(sendLibrary, CONFIG_TYPE_EXECUTOR);
  const receiveUln = await config(receiveLibrary, CONFIG_TYPE_ULN);
  if (!sameHex(sendUln, expectedUln) || !sameHex(sendExecutor, expectedExecutor)) {
    fail("send-lib ULN/Executor config not pinned to snapshot");
  }
  if (!sameHex(receiveUln, expectedUln)) {
    fail("receive-lib ULN config not pinned to snapshot");
  }
  if (isHex(sendUln) && sendUln !== "0x") {
    const decoded = decodeRequiredDvns(sendUln);
    errors.push(
      ...assertRequiredDvnCount(decoded.count).map((e) => `${side.label}: ${e}`),
      ...assertNoDeadDvnInRequired(decoded.required, chain.deadDvn).map(
        (e) => `${side.label}: ${e}`,
      ),
    );
  } else {
    fail("unable to read send ULN config for DVN asserts");
  }

  for (const param of buildEnforcedOptions(remoteEid)) {
    const current = await read<Hex>(
      oapp,
      KarPassportBridgeGatewayAbi as Abi,
      "enforcedOptions",
      [param.eid, param.msgType],
    );
    if (!sameHex(current, param.options)) {
      fail(`enforcedOptions msgType ${param.msgType} not set`);
    }
  }
  return errors;
}

async function wireErrors(): Promise<string[]> {
  const snapshot = loadLayerZeroMetadataSnapshot();
  const endpointAbi = loadEndpointAbi();
  const hubOApp = bridgeGatewayAddress(SEPOLIA_CHAIN_ID);
  const spokeOApp = bridgeGatewayAddress(ETHEREUM_SEPOLIA_CHAIN_ID);
  const errors = assertReciprocalPeers({
    hubEid: EID_HUB,
    spokeEid: EID_SPOKE,
    hubOApp,
    spokeOApp,
  });
  const sides: Side[] = [
    {
      label: "HUB Base Sepolia",
      localEid: EID_HUB,
      remoteEid: EID_SPOKE,
      oapp: hubOApp,
      remoteOApp: spokeOApp,
      client: createPublicClient({
        chain: baseSepolia,
        transport: http(SEPOLIA_PUBLIC_RPC),
      }) as PublicClient,
    },
    {
      label: "SPOKE Ethereum Sepolia",
      localEid: EID_SPOKE,
      remoteEid: EID_HUB,
      oapp: spokeOApp,
      remoteOApp: hubOApp,
      client: createPublicClient({
        chain: sepolia,
        transport: http(ETHEREUM_SEPOLIA_PUBLIC_RPC),
      }) as PublicClient,
    },
  ];
  for (const side of sides) {
    errors.push(...(await sideErrors(side, snapshot, endpointAbi)));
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
