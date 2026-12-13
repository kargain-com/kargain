/**
 * Build capture worlds from recorded / harness-minted HTTP fixtures.
 * Answers are status / headers / body / hops — product transport parses them.
 * Per-namespace gateways are an input (not the product registry), so tests can
 * give a namespace two gateways without a fixture storage row.
 */

import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

import {
  readConstructedBrokenHeader,
  readGraphql,
  readHarnessPassport,
  readHops,
  readProductDiscoveryGraphql,
  readRawBytes,
  RECORDED_IDS,
  type GatewayBase,
  type GraphQlFixture,
  type HopsFixture,
} from "../fixtures/ar-gateway-metadata/index.ts";
import {
  createRecordedFetch,
  worldFromRecorded,
  type MetadataCaptureWorld,
  type RecordedHttpResponse,
  type RecordedHttpRoute,
} from "./metadata-capture-sim.ts";

export const HARNESS_NAMESPACE = 84532;
/** First gateway used in multi-gateway harness worlds. */
export const HARNESS_GATEWAY_A = "https://ar-io.dev" as const;
/** Second gateway for mixed-source / only-first plants (not a product registry row). */
export const HARNESS_GATEWAY_B = "https://turbo-gateway.com" as const;
export const HARNESS_GATEWAY = HARNESS_GATEWAY_A;

export function harnessPassportUri(kind: "type3" | "type4" | "novin"): string {
  const { id } = readHarnessPassport(kind);
  return `ar://${id}`;
}

/** Two gateways for HARNESS_NAMESPACE; storage-row binding for every other ns. */
export function twoGatewayMap(
  bases: readonly string[] = [HARNESS_GATEWAY_A, HARNESS_GATEWAY_B],
): (namespace: number) => readonly string[] {
  return (namespace: number) => {
    if (namespace === HARNESS_NAMESPACE) return bases;
    return captureReadGatewaysForNamespace(namespace);
  };
}

/** Single gateway for HARNESS_NAMESPACE (matches production 84532 row). */
export function singleGatewayMap(
  base: string = HARNESS_GATEWAY_A,
): (namespace: number) => readonly string[] {
  return (namespace: number) => {
    if (namespace === HARNESS_NAMESPACE) return [base];
    return captureReadGatewaysForNamespace(namespace);
  };
}

function hopsToRawRoutes(
  gateway: string,
  id: string,
  hops: HopsFixture,
  rawBody: Uint8Array,
): RecordedHttpRoute {
  const responses: RecordedHttpResponse[] = [];
  for (let i = 0; i < hops.hops.length; i++) {
    const hop = hops.hops[i]!;
    const isLast = i === hops.hops.length - 1;
    if (hop.location != null && hop.location !== "" && !isLast) {
      responses.push({
        status: hop.status >= 300 && hop.status < 400 ? hop.status : 302,
        location: hop.location,
        headers: { location: hop.location },
      });
    } else {
      responses.push({
        status: hops.status,
        headers: hops.headers,
        body: rawBody,
      });
    }
  }
  if (responses.length === 0) {
    responses.push({ status: hops.status, headers: hops.headers, body: rawBody });
  }
  return {
    method: "GET",
    url: `${gateway.replace(/\/$/, "")}/raw/${id}`,
    responses,
  };
}

function graphqlRoute(
  gateway: string,
  id: string,
  gql: GraphQlFixture,
): RecordedHttpRoute {
  if (gql.request == null) {
    throw new Error(
      `GraphQL fixture for ${gateway} ${id} missing recorded request`,
    );
  }
  if (gql.request.variables.id !== id) {
    throw new Error(
      `GraphQL fixture request variables.id ${String(gql.request.variables.id)} !== ${id}`,
    );
  }
  return {
    method: "POST",
    url: `${gateway.replace(/\/$/, "")}/graphql`,
    graphqlRequest: {
      query: gql.request.query,
      variables: { ...gql.request.variables },
    },
    responses: [
      {
        status: gql.status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(gql.body),
      },
    ],
  };
}

/** HTTP routes for a harness-minted passport on one gateway. */
export function harnessPassportRoutes(
  kind: "type3" | "type4" | "novin",
  opts?: { brokenGraphql?: GraphQlFixture; gateway?: string },
): RecordedHttpRoute[] {
  const { id, payload, header } = readHarnessPassport(kind);
  const gateway = opts?.gateway ?? HARNESS_GATEWAY_A;
  const gql = opts?.brokenGraphql ?? header;
  return [
    graphqlRoute(gateway, id, gql),
    {
      method: "GET",
      url: `${gateway}/raw/${id}`,
      responses: [
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(payload.byteLength),
          },
          body: payload,
        },
      ],
    },
  ];
}

function brokenHarnessGraphql(): GraphQlFixture {
  const type3 = readHarnessPassport("type3");
  const brokenTx = {
    ...(type3.header.body.data!.transaction as Record<string, unknown>),
    signature: (readConstructedBrokenHeader().body.data!.transaction as {
      signature: string;
    }).signature,
  };
  return {
    status: 200,
    request: type3.header.request,
    body: { data: { transaction: brokenTx } },
  };
}

/** Broken GraphQL on A, good header+bytes on B (mixed / only-first plants). */
export function brokenFirstGoodSecondRoutes(): RecordedHttpRoute[] {
  const broken = brokenHarnessGraphql();
  return [
    ...harnessPassportRoutes("type3", { brokenGraphql: broken, gateway: HARNESS_GATEWAY_A }),
    ...harnessPassportRoutes("type3", { gateway: HARNESS_GATEWAY_B }),
  ];
}

/**
 * Mixed source: good header only on A (raw missing/wrong), good bytes only on B
 * (header broken). Product must take header from A and bytes from B.
 */
export function mixedSourceRoutes(): RecordedHttpRoute[] {
  const type3 = readHarnessPassport("type3");
  const broken = brokenHarnessGraphql();
  return [
    graphqlRoute(HARNESS_GATEWAY_A, type3.id, type3.header),
    {
      method: "GET",
      url: `${HARNESS_GATEWAY_A}/raw/${type3.id}`,
      responses: [
        {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from("not-the-proven-bytes"),
        },
      ],
    },
    graphqlRoute(HARNESS_GATEWAY_B, type3.id, broken),
    {
      method: "GET",
      url: `${HARNESS_GATEWAY_B}/raw/${type3.id}`,
      responses: [
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(type3.payload.byteLength),
          },
          body: type3.payload,
        },
      ],
    },
  ];
}

/** Recorded ar-io.dev answers for the 84532 sandbox passport RQBk… */
export function rqbkArioRoutes(): RecordedHttpRoute[] {
  const id = RECORDED_IDS.type3Sandbox84532;
  const gateway: GatewayBase = "https://ar-io.dev";
  const hops = readHops(gateway, id);
  const raw = readRawBytes(gateway, id);
  const gql = readGraphql(gateway, id);
  return [graphqlRoute(gateway, id, gql), hopsToRawRoutes(gateway, id, hops, raw)];
}

/** Recorded HTTP routes for one gateway + id (current-query GraphQL + raw). */
export function recordedGatewayRoutes(
  gateway: GatewayBase,
  id: string,
): RecordedHttpRoute[] {
  const hops = readHops(gateway, id);
  const raw = readRawBytes(gateway, id);
  const gql = readGraphql(gateway, id);
  return [graphqlRoute(gateway, id, gql), hopsToRawRoutes(gateway, id, hops, raw)];
}

/**
 * World whose only read gateway is a mainnet storage-row gateway, serving that
 * gateway's recorded answers for one permanent item (2Z3IN… or zxCp…).
 */
export function worldWithRecordedMainnetItem(args: {
  gateway: "https://turbo-gateway.com" | "https://arweave.net";
  id: string;
}): MetadataCaptureWorld {
  const recorded = createRecordedFetch(
    recordedGatewayRoutes(args.gateway, args.id),
  );
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    gatewaysForNamespace: singleGatewayMap(args.gateway),
  });
}

export function worldWithHarnessPassport(args?: {
  brokenHeaderFirst?: boolean;
  brokenHeaderOnly?: boolean;
}): MetadataCaptureWorld {
  if (args?.brokenHeaderOnly) {
    const recorded = createRecordedFetch(
      harnessPassportRoutes("type3", { brokenGraphql: brokenHarnessGraphql() }),
    );
    return worldFromRecorded(recorded, {
      maxBytes: METADATA_DOCUMENT_MAX_BYTES,
      startMs: 1_000_000,
      gatewaysForNamespace: singleGatewayMap(HARNESS_GATEWAY_A),
    });
  }
  if (args?.brokenHeaderFirst) {
    const recorded = createRecordedFetch(brokenFirstGoodSecondRoutes());
    return worldFromRecorded(recorded, {
      maxBytes: METADATA_DOCUMENT_MAX_BYTES,
      startMs: 1_000_000,
      gatewaysForNamespace: twoGatewayMap(),
    });
  }
  const recorded = createRecordedFetch(harnessPassportRoutes("type3"));
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    startMs: 1_000_000,
    gatewaysForNamespace: singleGatewayMap(HARNESS_GATEWAY_A),
  });
}

/** Discovery route from the recorded fixture's own request (never restated). */
function discoveryRoute(
  gateway: string,
  kind: "empty" | "nonempty",
): RecordedHttpRoute {
  const gql = readProductDiscoveryGraphql(kind);
  return {
    method: "POST",
    url: `${gateway.replace(/\/$/, "")}/graphql`,
    graphqlRequest: {
      query: gql.request.query,
      variables: { ...gql.request.variables },
    },
    responses: [
      {
        status: gql.status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(gql.body),
      },
    ],
  };
}

/**
 * Sandbox read-gateway world on ar-io.dev: the recorded product-item discovery
 * answer plus, when non-empty, the harness type-3 header and raw routes for the
 * id the discovery lists (or its broken header when `brokenHeaderOnly`).
 * Empty discovery serves no item routes.
 */
export function worldWithSandboxDiscovery(args: {
  discovery: "empty" | "nonempty";
  brokenHeaderOnly?: boolean;
}): MetadataCaptureWorld {
  const gateway = HARNESS_GATEWAY_A;
  const routes: RecordedHttpRoute[] = [discoveryRoute(gateway, args.discovery)];
  if (args.discovery === "nonempty") {
    routes.push(
      ...harnessPassportRoutes("type3", {
        gateway,
        ...(args.brokenHeaderOnly
          ? { brokenGraphql: brokenHarnessGraphql() }
          : {}),
      }),
    );
  }
  return worldFromRecorded(createRecordedFetch(routes), {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    startMs: 1_000_000,
    gatewaysForNamespace: singleGatewayMap(gateway),
  });
}

export function worldWithRqbk(): MetadataCaptureWorld {
  const recorded = createRecordedFetch(rqbkArioRoutes());
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    gatewaysForNamespace: singleGatewayMap(HARNESS_GATEWAY_A),
  });
}

export function worldWithHarnessType4(): MetadataCaptureWorld {
  const recorded = createRecordedFetch(harnessPassportRoutes("type4"));
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    gatewaysForNamespace: singleGatewayMap(HARNESS_GATEWAY_A),
  });
}

export function worldMixedSource(): MetadataCaptureWorld {
  const recorded = createRecordedFetch(mixedSourceRoutes());
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    gatewaysForNamespace: twoGatewayMap(),
  });
}

export function emptyWorld(): MetadataCaptureWorld {
  const recorded = createRecordedFetch([]);
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    gatewaysForNamespace: singleGatewayMap(),
  });
}
