/**
 * Build simulated worlds from recorded / harness-minted fixtures.
 */

import {
  readConstructedBrokenHeader,
  readGraphql,
  readHarnessPassport,
  readRawBytes,
  RECORDED_IDS,
  type SignatureHeader,
} from "../fixtures/ar-gateway-metadata/index.ts";
import { METADATA_DOCUMENT_MAX_BYTES } from "./metadata-capture-schema.ts";
import {
  createGatewaySim,
  createSimClock,
  type MetadataCaptureWorld,
} from "./metadata-capture-sim.ts";

export const HARNESS_NAMESPACE = 84532;

export function harnessPassportUri(kind: "type3" | "type4" | "novin"): string {
  const { id } = readHarnessPassport(kind);
  return `ar://${id}`;
}

export function worldWithHarnessPassport(args?: {
  brokenHeaderFirst?: boolean;
  secondGatewayGood?: boolean;
}): MetadataCaptureWorld {
  const type3 = readHarnessPassport("type3");
  const header = type3.header.body.data!.transaction as SignatureHeader;
  const broken = readConstructedBrokenHeader().body.data!
    .transaction as SignatureHeader;
  // Broken fixture is for the recorded type3Both id; for harness passport we
  // synthesize a broken header with the harness id but garbage signature.
  const brokenForHarness: SignatureHeader = {
    ...header,
    signature: broken.signature,
  };

  const ario = createGatewaySim("https://ar-io.dev", [
    {
      id: type3.id,
      answer: args?.brokenHeaderFirst
        ? {
            raw: type3.payload,
            header: brokenForHarness,
          }
        : {
            raw: type3.payload,
            header,
          },
    },
  ]);
  const turbo = createGatewaySim("https://turbo-gateway.com", [
    {
      id: type3.id,
      answer: {
        raw: type3.payload,
        header,
      },
    },
  ]);

  const gateways = args?.brokenHeaderFirst
    ? [ario, turbo]
    : args?.secondGatewayGood === false
      ? [ario]
      : [turbo, ario];

  return {
    gateways,
    clock: createSimClock(1_000_000),
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    timeoutMs: 5_000,
  };
}

export function worldType3BothBrokenThenGood(): MetadataCaptureWorld {
  // Use recorded type3Both id with broken ar-io header + good turbo header/bytes.
  // Payload is not passport JSON — for gateway-selection / proof plants only.
  const id = RECORDED_IDS.type3Both;
  const raw = readRawBytes("https://turbo-gateway.com", id);
  const good = readGraphql("https://turbo-gateway.com", id).body.data!
    .transaction as SignatureHeader;
  const broken = readConstructedBrokenHeader().body.data!
    .transaction as SignatureHeader;

  return {
    gateways: [
      createGatewaySim("https://ar-io.dev", [
        { id, answer: { raw, header: broken } },
      ]),
      createGatewaySim("https://turbo-gateway.com", [
        { id, answer: { raw, header: good } },
      ]),
    ],
    clock: createSimClock(),
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    timeoutMs: 5_000,
  };
}

export function emptyWorld(gateways: string[]): MetadataCaptureWorld {
  return {
    gateways: gateways.map((b) => createGatewaySim(b, [])),
    clock: createSimClock(),
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    timeoutMs: 5_000,
  };
}
