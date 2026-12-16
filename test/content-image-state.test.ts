import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  contentImageAfterError,
  contentImagePhaseAt,
} from "../lib/storage/content-image-state.ts";
import { storageServiceRow } from "../lib/storage/storage-service-rows.ts";

const TX = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
const MAINNET_GATEWAYS = storageServiceRow("turbo-ardrive").readGateways.map((g) =>
  g.replace(/\/$/, ""),
);
const MAINNET_URLS = MAINNET_GATEWAYS.map((g) => `${g}/${TX}`);

describe("content-image-state", () => {
  it("reaches unavailable through the same calls ContentImage makes", () => {
    // ContentImage: contentImagePhaseAt(ref) then contentImageAfterError on each onError.
    // Permanent row has two gateways — plant that list via a loading phase shaped like phaseAt.
    let phase = {
      kind: "loading" as const,
      url: MAINNET_URLS[0]!,
      index: 0,
      urls: MAINNET_URLS,
    };
    phase = contentImageAfterError(phase) as typeof phase;
    assert.equal(phase.kind, "loading");
    assert.equal(phase.url, MAINNET_URLS[1]);
    assert.equal(phase.index, 1);

    const unavailable = contentImageAfterError(phase);
    assert.equal(unavailable.kind, "unavailable");
    // Component stores this value and renders it — no index remapping.
    assert.deepEqual(unavailable, { kind: "unavailable" });
  });

  it("sandbox row: phaseAt then one afterError is unavailable", () => {
    const initial = contentImagePhaseAt({
      kind: "arweave",
      namespace: 84532,
      id: TX,
    });
    assert.equal(initial.kind, "loading");
    if (initial.kind !== "loading") return;
    assert.equal(initial.url, `https://ar-io.dev/${TX}`);
    assert.equal(contentImageAfterError(initial).kind, "unavailable");
  });

  it("is unavailable for absences and for an arweave ref with no gateways", () => {
    assert.equal(
      contentImagePhaseAt({ kind: "absent", reason: "empty" }).kind,
      "absent",
    );
    assert.equal(
      contentImagePhaseAt({
        kind: "arweave",
        namespace: 8453,
        id: TX,
      }).kind,
      "unavailable",
    );
  });
});
