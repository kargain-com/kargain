/**
 * The one read-only verifier of a LayerZero pathway side (SPEC §7.6): peer,
 * send / receive library, ULN + Executor config, required-DVN asserts and
 * enforced options, compared with the metadata snapshot. Used by the wire tool
 * (after its writes) and by the provider canary, so the two cannot disagree.
 *
 * Side-effect free: no dotenv, no deployment manifest, no env var, no write.
 * The caller supplies the client and the ABIs.
 */

import { createRequire } from "node:module";
import {
  decodeAbiParameters,
  getAddress,
  isHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

import type { LayerZeroMetadataSnapshot } from "./layerzero-metadata.js";
import {
  assertLibrariesPinned,
  assertNoDeadDvnInRequired,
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

/** Endpoint message-library manager ABI (`getSendLibrary`, `getConfig`, …). */
export function loadEndpointMessageLibAbi(): Abi {
  const json = require(
    "@layerzerolabs/lz-evm-protocol-v2/artifacts/contracts/interfaces/IMessageLibManager.sol/IMessageLibManager.json",
  ) as { abi: Abi };
  return json.abi;
}

/** Required DVN count and addresses of an ABI-encoded ULN config. */
export function decodeRequiredDvns(config: Hex): { count: number; required: Address[] } {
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

/**
 * §7.6 errors of one side of a pathway, read from chain now. Empty array means
 * the side matches the snapshot. `remoteOApp` is an address for an EVM remote
 * and a base58 pubkey for an SVM remote (see `peerToBytes32`).
 */
export async function assertPathwaySideReadOnly(args: {
  snapshot: LayerZeroMetadataSnapshot;
  label: string;
  localEid: number;
  remoteEid: number;
  oapp: Address;
  remoteOApp: string;
  publicClient: PublicClient;
  oappAbi: Abi;
  endpointAbi: Abi;
}): Promise<string[]> {
  const { snapshot, label, localEid, remoteEid, oapp, remoteOApp, publicClient } = args;
  const errors: string[] = [];
  const fail = (message: string): void => {
    errors.push(`${label}: ${message}`);
  };
  const chain = requireEvmChain(snapshot, localEid);
  const endpoint = getAddress(chain.endpointV2);
  const read = <T>(address: Address, abi: Abi, functionName: string, fnArgs: readonly unknown[]): Promise<T> =>
    publicClient.readContract({ address, abi, functionName, args: fnArgs }) as Promise<T>;

  const uln = buildUlnConfig({
    confirmations: ulnConfirmationsForDirection(snapshot, localEid, remoteEid),
    requiredDVNs: requiredDvnsForPathway(snapshot, localEid, remoteEid),
  });
  const expectedUln = encodeUlnConfig(uln);
  const expectedExecutor = encodeExecutorConfig(buildExecutorConfig(chain.executor));

  // --- peer ---
  if (remoteOApp === "" || remoteOApp === zeroAddress) {
    fail("remote OApp address unavailable — cannot assert peer");
  } else {
    const peer = await read<Hex>(oapp, args.oappAbi, "peers", [remoteEid]);
    if (!sameHex(peer, peerToBytes32(remoteEid, remoteOApp))) {
      fail(`peer for eid ${remoteEid} not set (got ${peer})`);
    }
  }

  // --- libraries ---
  const sendLibrary = getAddress(
    await read<Address>(endpoint, args.endpointAbi, "getSendLibrary", [oapp, remoteEid]),
  );
  const isDefaultSend = await read<boolean>(endpoint, args.endpointAbi, "isDefaultSendLibrary", [
    oapp,
    remoteEid,
  ]);
  const [receiveRaw, isDefaultReceive] = await read<[Address, boolean]>(
    endpoint,
    args.endpointAbi,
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
    }).map((e) => `${label}: ${e}`),
  );

  // --- ULN + Executor config, DVN asserts ---
  const config = (lib: Address, type: number): Promise<Hex> =>
    read<Hex>(endpoint, args.endpointAbi, "getConfig", [oapp, lib, remoteEid, type]);
  let sendUln: Hex | null = null;
  try {
    sendUln = await config(sendLibrary, CONFIG_TYPE_ULN);
    const sendExecutor = await config(sendLibrary, CONFIG_TYPE_EXECUTOR);
    if (!sameHex(sendUln, expectedUln) || !sameHex(sendExecutor, expectedExecutor)) {
      fail("send-lib ULN/Executor config not pinned to snapshot");
    }
  } catch {
    fail("send-lib ULN/Executor config not pinned to snapshot");
  }
  try {
    const receiveUln = await config(receiveLibrary, CONFIG_TYPE_ULN);
    if (!sameHex(receiveUln, expectedUln)) {
      fail("receive-lib ULN config not pinned to snapshot");
    }
  } catch {
    fail("receive-lib ULN config not pinned to snapshot");
  }
  if (sendUln != null && isHex(sendUln) && sendUln !== "0x") {
    const decoded = decodeRequiredDvns(sendUln);
    errors.push(
      ...assertRequiredDvnCount(decoded.count).map((e) => `${label}: ${e}`),
      ...assertNoDeadDvnInRequired(decoded.required, chain.deadDvn).map((e) => `${label}: ${e}`),
    );
  } else {
    fail("unable to read send ULN config for DVN asserts");
  }

  // --- enforced options ---
  for (const param of buildEnforcedOptions(remoteEid)) {
    const current = await read<Hex>(oapp, args.oappAbi, "enforcedOptions", [
      param.eid,
      param.msgType,
    ]);
    if (!sameHex(current, param.options)) {
      fail(`enforcedOptions msgType ${param.msgType} not set`);
    }
  }
  return errors;
}
