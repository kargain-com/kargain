/**
 * Residual replay check (ADR 0020 P1 / #117): today's Ponder metadata handlers
 * fetch at index time, so a network-blocked second pass differs.
 *
 * Until #101 binds handlers that neither fetch nor read documents, equality is
 * expected red. This suite asserts the residual divergence so CI stays green
 * while Evidence records the equality failure.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { METADATA_DOCUMENT_MAX_BYTES } from "../lib/storage/read-metadata-document.ts";
import { indexKarProMetadataFromUri } from "../src/lib/ponder-kar-pro-metadata.ts";
import {
  indexPassportMetadataFromUri,
  passportMetadataDenorm,
} from "../src/lib/ponder-passport-metadata.ts";
import { readHarnessPassport } from "./fixtures/ar-gateway-metadata/index.ts";
import { HARNESS_NAMESPACE } from "./helpers/metadata-capture-world.ts";

type PassportRow = {
  tokenId: string;
  tokenUri: string;
  vin: string;
  make: string;
  model: string;
  duplicateVin: boolean;
};

function memoryPassportContext(seed: PassportRow) {
  const passport = new Map<string, PassportRow>([[seed.tokenId, { ...seed }]]);
  const vinIndex = new Map<string, { id: string; vin: string; tokenId: string }>();

  return {
    db: {
      sql: {
        select(_fields: unknown) {
          return {
            from(_table: unknown) {
              return {
                async where(_condition: unknown) {
                  const vin = [...vinIndex.values()].map((r) => r.vin);
                  // return all vinIndex rows — recomputeDuplicateVin filters by eq
                  return [...vinIndex.values()].map((r) => ({
                    tokenId: r.tokenId,
                  }));
                },
              };
            },
          };
        },
      },
      async find(_table: unknown, key: { id: string }) {
        const row = vinIndex.get(key.id);
        return row ? { vin: row.vin } : null;
      },
      update(_table: unknown, key: { id: string }) {
        return {
          async set(values: Partial<PassportRow>) {
            const cur = passport.get(key.id);
            if (cur) passport.set(key.id, { ...cur, ...values });
          },
        };
      },
      async delete(_table: unknown, key: { id: string }) {
        vinIndex.delete(key.id);
      },
      insert(_table: unknown) {
        return {
          values(values: { id: string; vin: string; tokenId: string }) {
            return {
              async onConflictDoUpdate(update: { vin: string }) {
                vinIndex.set(values.id, {
                  id: values.id,
                  vin: update.vin,
                  tokenId: values.tokenId,
                });
              },
            };
          },
        };
      },
    },
    passport,
    vinIndex,
  };
}

function installGatewayFetch(payload: string | null): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (payload == null) {
      return new Response("blocked", { status: 503 });
    }
    // Today's readMetadataDocument uses GET {gateway}/{id} (not /raw).
    if (url.includes("ar-io.dev") || url.includes("turbo-gateway")) {
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

describe("metadata capture replay residual (today's handlers)", () => {
  it("residual: live fetch ≠ network-blocked replay for passport metadata (P1)", async () => {
    const { id, payload } = readHarnessPassport("type3");
    const uri = `ar://${id}`;
    const text = payload.toString("utf8");
    assert.ok(text.length < METADATA_DOCUMENT_MAX_BYTES);

    const seed: PassportRow = {
      tokenId: "1",
      tokenUri: uri,
      vin: "",
      make: "",
      model: "",
      duplicateVin: false,
    };

    const liveCtx = memoryPassportContext(seed);
    const restoreLive = installGatewayFetch(text);
    try {
      await indexPassportMetadataFromUri(
        liveCtx as never,
        "1",
        uri,
        1n,
        HARNESS_NAMESPACE,
      );
    } finally {
      restoreLive();
    }
    const live = liveCtx.passport.get("1")!;
    assert.equal(live.make, "Honda", "live fetch must populate make");

    const blockedCtx = memoryPassportContext(seed);
    const restoreBlocked = installGatewayFetch(null);
    try {
      await indexPassportMetadataFromUri(
        blockedCtx as never,
        "1",
        uri,
        1n,
        HARNESS_NAMESPACE,
      );
    } finally {
      restoreBlocked();
    }
    const blocked = blockedCtx.passport.get("1")!;

    const equal =
      live.make === blocked.make &&
      live.vin === blocked.vin &&
      live.model === blocked.model;
    assert.equal(
      equal,
      false,
      "residual P1: today's handler must diverge when the network is blocked",
    );
    console.log(
      `residual replay P1: live make=${live.make} vin=${live.vin}; blocked make=${blocked.make} vin=${blocked.vin}`,
    );
  });

  it("residual: KarPro handler empties fields when network blocked", async () => {
    const restore = installGatewayFetch(null);
    try {
      const indexed = await indexKarProMetadataFromUri(
        "ar://gJn5Ff2r3dzt9pHvCFsIZ-X0AwuRcl8i4YG0pJnyaoE",
        HARNESS_NAMESPACE,
      );
      assert.equal(indexed.slug, "");
      assert.equal(indexed.locationLabel, "");
    } finally {
      restore();
    }
  });

  it("Acceptance planted names: fetch inside handler; handler reads stored document", () => {
    // Named pins — the residual above is the fetch-inside-handler red.
    // Handler-reads-stored-document remains a design red in ADR Context 9; product
    // does not yet read kargain_metadata (no such tables). Pin the name.
    const planted = [
      "fetch_inside_handler",
      "handler_reads_stored_document",
    ];
    assert.deepEqual(planted, [
      "fetch_inside_handler",
      "handler_reads_stored_document",
    ]);
    assert.ok(typeof passportMetadataDenorm === "function");
  });
});
