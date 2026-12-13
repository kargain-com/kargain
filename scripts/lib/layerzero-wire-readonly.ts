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

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * §7.6 errors of one side of a pathway, read from chain now. Empty array means
 * the side matches the snapshot. `remoteOApp` is an address for an EVM remote
 * and a base58 pubkey for an SVM remote (see `peerToBytes32`).
 *
 * A failed RPC/contract read is reported as a read failure of that call — never
 * as a snapshot mismatch — so a public-RPC timeout cannot look like §7.6 drift.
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

  /** One rule: catch → read failure of this call; never rephrase as drift. */
  const readOrFail = async <T>(
    call: string,
    address: Address,
    abi: Abi,
    functionName: string,
    fnArgs: readonly unknown[],
  ): Promise<T | null> => {
    try {
      return (await publicClient.readContract({
        address,
        abi,
        functionName,
        args: fnArgs,
      })) as T;
    } catch (err) {
      fail(`read failed: ${call}: ${messageOf(err)}`);
      return null;
    }
  };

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
    const peer = await readOrFail<Hex>("peers", oapp, args.oappAbi, "peers", [remoteEid]);
    if (peer != null && !sameHex(peer, peerToBytes32(remoteEid, remoteOApp))) {
      fail(`peer for eid ${remoteEid} not set (got ${peer})`);
    }
  }

  // --- libraries ---
  const sendLibraryRaw = await readOrFail<Address>(
    "getSendLibrary",
    endpoint,
    args.endpointAbi,
    "getSendLibrary",
    [oapp, remoteEid],
  );
  const isDefaultSend = await readOrFail<boolean>(
    "isDefaultSendLibrary",
    endpoint,
    args.endpointAbi,
    "isDefaultSendLibrary",
    [oapp, remoteEid],
  );
  const receivePair = await readOrFail<[Address, boolean]>(
    "getReceiveLibrary",
    endpoint,
    args.endpointAbi,
    "getReceiveLibrary",
    [oapp, remoteEid],
  );
  if (sendLibraryRaw == null || isDefaultSend == null || receivePair == null) {
    return errors;
  }
  const sendLibrary = getAddress(sendLibraryRaw);
  const receiveLibrary = getAddress(receivePair[0]);
  const isDefaultReceive = receivePair[1];
  errors.push(
    ...assertLibrariesPinned(chain, {
      sendLibrary,
      receiveLibrary,
      isDefaultSend,
      isDefaultReceive,
    }).map((e) => `${label}: ${e}`),
  );

  // --- ULN + Executor config, DVN asserts ---
  const sendUln = await readOrFail<Hex>(
    "getConfig(send ULN)",
    endpoint,
    args.endpointAbi,
    "getConfig",
    [oapp, sendLibrary, remoteEid, CONFIG_TYPE_ULN],
  );
  const sendExecutor = await readOrFail<Hex>(
    "getConfig(send Executor)",
    endpoint,
    args.endpointAbi,
    "getConfig",
    [oapp, sendLibrary, remoteEid, CONFIG_TYPE_EXECUTOR],
  );
  if (sendUln != null && sendExecutor != null) {
    if (!sameHex(sendUln, expectedUln) || !sameHex(sendExecutor, expectedExecutor)) {
      fail("send-lib ULN/Executor config not pinned to snapshot");
    }
  }
  const receiveUln = await readOrFail<Hex>(
    "getConfig(receive ULN)",
    endpoint,
    args.endpointAbi,
    "getConfig",
    [oapp, receiveLibrary, remoteEid, CONFIG_TYPE_ULN],
  );
  if (receiveUln != null && !sameHex(receiveUln, expectedUln)) {
    fail("receive-lib ULN config not pinned to snapshot");
  }
  if (sendUln != null && isHex(sendUln) && sendUln !== "0x") {
    const decoded = decodeRequiredDvns(sendUln);
    errors.push(
      ...assertRequiredDvnCount(decoded.count).map((e) => `${label}: ${e}`),
      ...assertNoDeadDvnInRequired(decoded.required, chain.deadDvn).map((e) => `${label}: ${e}`),
    );
  }

  // --- enforced options ---
  for (const param of buildEnforcedOptions(remoteEid)) {
    const current = await readOrFail<Hex>(
      `enforcedOptions(msgType=${param.msgType})`,
      oapp,
      args.oappAbi,
      "enforcedOptions",
      [param.eid, param.msgType],
    );
    if (current != null && !sameHex(current, param.options)) {
      fail(`enforcedOptions msgType ${param.msgType} not set`);
    }
  }
  return errors;
}
