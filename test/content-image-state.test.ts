import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  contentImageAfterError,
  contentImageInitialPhase,
} from "../lib/storage/content-image-state.ts";
import { storageServiceRow } from "../lib/storage/storage-service-rows.ts";

const TX = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
const MAINNET_GATEWAYS = storageServiceRow("turbo-ardrive").readGateways.map((g) =>
  g.replace(/\/$/, ""),
);
const MAINNET_URLS = MAINNET_GATEWAYS.map((g) => `${g}/${TX}`);

describe("content-image-state", () => {
  it("starts on the first gateway and advances to the second on error", () => {
    const planted = {
      kind: "loading" as const,
      url: MAINNET_URLS[0]!,
      index: 0,
      urls: MAINNET_URLS,
    };
    const second = contentImageAfterError(planted);
    assert.equal(second.kind, "loading");
    if (second.kind !== "loading") return;
    assert.equal(second.url, MAINNET_URLS[1]);
    assert.equal(second.index, 1);
    assert.equal(contentImageAfterError(second).kind, "unavailable");
  });

  it("treats timeout the same as a load error (advance / unavailable)", () => {
    const planted = {
      kind: "loading" as const,
      url: MAINNET_URLS[0]!,
      index: 0,
      urls: MAINNET_URLS,
    };
    const afterTimeout = contentImageAfterError(planted);
    assert.equal(afterTimeout.kind, "loading");
    if (afterTimeout.kind !== "loading") return;
    assert.equal(afterTimeout.url, MAINNET_URLS[1]);
  });

  it("sandbox row: single gateway then unavailable", () => {
    const initial = contentImageInitialPhase({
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
      contentImageInitialPhase({ kind: "absent", reason: "empty" }).kind,
      "absent",
    );
    assert.equal(
      contentImageInitialPhase({
        kind: "arweave",
        namespace: 8453,
        id: TX,
      }).kind,
      "unavailable",
    );
  });
});
