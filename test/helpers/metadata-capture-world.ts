/**
 * Build capture worlds from recorded / harness-minted HTTP fixtures.
 * Answers are status / headers / body / hops — product transport parses them.
 */

import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

import {
  readConstructedBrokenHeader,
  readGraphql,
  readHarnessPassport,
  readHops,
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
/** Gateway bases for 84532 (turbo-ario-sandbox storage row). */
export const HARNESS_GATEWAY = "https://ar-io.dev" as const;

export function harnessPassportUri(kind: "type3" | "type4" | "novin"): string {
  const { id } = readHarnessPassport(kind);
  return `ar://${id}`;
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
  return {
    method: "POST",
    url: `${gateway.replace(/\/$/, "")}/graphql`,
    responses: [
      {
        status: gql.status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(gql.body),
      },
    ],
  };
}

/** HTTP routes for a harness-minted passport on the namespace's storage gateway. */
export function harnessPassportRoutes(
  kind: "type3" | "type4" | "novin",
  opts?: { brokenGraphql?: GraphQlFixture; gateway?: string },
): RecordedHttpRoute[] {
  const { id, payload, header } = readHarnessPassport(kind);
  const gateway = opts?.gateway ?? HARNESS_GATEWAY;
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

/** Recorded ar-io.dev answers for the 84532 sandbox passport RQBk… */
export function rqbkArioRoutes(): RecordedHttpRoute[] {
  const id = RECORDED_IDS.type3Sandbox84532;
  const gateway: GatewayBase = "https://ar-io.dev";
  const hops = readHops(gateway, id);
  const raw = readRawBytes(gateway, id);
  const gql = readGraphql(gateway, id);
  return [graphqlRoute(gateway, id, gql), hopsToRawRoutes(gateway, id, hops, raw)];
}

/** Turbo type-4 recorded answers, remapped onto ar-io.dev for 84532 storage row. */
export function type4HarnessViaArioRoutes(): RecordedHttpRoute[] {
  return harnessPassportRoutes("type4");
}

/**
 * Broken GraphQL on ar-io for harness type3; good answers on turbo-gateway.com.
 * Product (per-namespace) only asks ar-io for 84532; union plant also asks turbo.
 */
export function brokenArioGoodTurboRoutes(): {
  routes: RecordedHttpRoute[];
  id: string;
} {
  const type3 = readHarnessPassport("type3");
  const brokenTx = {
    ...(type3.header.body.data!.transaction as Record<string, unknown>),
    signature: (readConstructedBrokenHeader().body.data!.transaction as {
      signature: string;
    }).signature,
  };
  const brokenGql: GraphQlFixture = {
    status: 200,
    body: { data: { transaction: brokenTx } },
  };
  const ario = harnessPassportRoutes("type3", { brokenGraphql: brokenGql });
  const turbo = harnessPassportRoutes("type3", {
    gateway: "https://turbo-gateway.com",
  });
  return { routes: [...ario, ...turbo], id: type3.id };
}

export function worldWithHarnessPassport(args?: {
  brokenHeaderOnly?: boolean;
}): MetadataCaptureWorld {
  const routes = args?.brokenHeaderOnly
    ? (() => {
        const type3 = readHarnessPassport("type3");
        const brokenTx = {
          ...(type3.header.body.data!.transaction as Record<string, unknown>),
          signature: (readConstructedBrokenHeader().body.data!.transaction as {
            signature: string;
          }).signature,
        };
        return harnessPassportRoutes("type3", {
          brokenGraphql: {
            status: 200,
            body: { data: { transaction: brokenTx } },
          },
        });
      })()
    : harnessPassportRoutes("type3");
  const recorded = createRecordedFetch(routes);
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
    startMs: 1_000_000,
  });
}

export function worldWithRqbk(): MetadataCaptureWorld {
  const recorded = createRecordedFetch(rqbkArioRoutes());
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
  });
}

export function worldWithHarnessType4(): MetadataCaptureWorld {
  const recorded = createRecordedFetch(type4HarnessViaArioRoutes());
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
  });
}

export function emptyWorld(): MetadataCaptureWorld {
  const recorded = createRecordedFetch([]);
  return worldFromRecorded(recorded, {
    maxBytes: METADATA_DOCUMENT_MAX_BYTES,
  });
}
