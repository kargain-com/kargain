import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";

import { ContentImage } from "../components/media/content-image.tsx";
import {
  MEDIA_UNAVAILABLE_COPY,
  mediaReferenceKey,
  parseMediaReference,
} from "../lib/storage/media-reference.ts";
import { STORAGE_SOLANA_DEVNET_NAMESPACE } from "../lib/storage/storage-service-rows.ts";

const TX = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";

describe("parseMediaReference", () => {
  it("accepts ar:// and bare 43-char ids for a namespaced row", () => {
    assert.deepEqual(parseMediaReference(`ar://${TX}`, 84532), {
      kind: "arweave",
      namespace: 84532,
      id: TX,
    });
    assert.deepEqual(parseMediaReference(TX, 84532), {
      kind: "arweave",
      namespace: 84532,
      id: TX,
    });
  });

  it("names empty, unsupported form, and no storage row", () => {
    assert.deepEqual(parseMediaReference("  ", 84532), {
      kind: "absent",
      reason: "empty",
    });
    assert.deepEqual(parseMediaReference("https://example.com/x.jpg", 84532), {
      kind: "absent",
      reason: "unsupported_form",
    });
    assert.deepEqual(parseMediaReference("ar://short", 84532), {
      kind: "absent",
      reason: "unsupported_form",
    });
    assert.deepEqual(parseMediaReference(`ar://${TX}`, 8453), {
      kind: "absent",
      reason: "no_storage_row",
    });
  });

  it("resolves a Solana record from its own row without an EVM pin", () => {
    const ref = parseMediaReference(`ar://${TX}`, STORAGE_SOLANA_DEVNET_NAMESPACE);
    assert.deepEqual(ref, {
      kind: "arweave",
      namespace: STORAGE_SOLANA_DEVNET_NAMESPACE,
      id: TX,
    });
  });
});

describe("mediaReferenceKey", () => {
  it("is the sole identity string for arweave and absence arms", () => {
    assert.equal(
      mediaReferenceKey({ kind: "arweave", namespace: 84532, id: TX }),
      `ar:84532:${TX}`,
    );
    assert.equal(
      mediaReferenceKey({ kind: "absent", reason: "empty" }),
      "abs:empty",
    );
    assert.notEqual(
      mediaReferenceKey({ kind: "arweave", namespace: 84532, id: TX }),
      mediaReferenceKey({ kind: "arweave", namespace: 11155111, id: TX }),
    );
  });
});

describe("ContentImage unavailable for named absences", () => {
  for (const reason of ["empty", "unsupported_form", "no_storage_row"] as const) {
    it(`renders ${MEDIA_UNAVAILABLE_COPY} for absent.${reason}`, () => {
      const html = renderToStaticMarkup(
        createElement(ContentImage, {
          reference: { kind: "absent", reason },
          alt: "cover",
          sizes: "100vw",
        }),
      );
      assert.match(html, new RegExp(MEDIA_UNAVAILABLE_COPY));
      assert.doesNotMatch(html, /<img/i);
    });
  }
});
