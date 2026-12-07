import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  METADATA_DOCUMENT_MAX_BYTES,
  readMetadataDocument,
} from "../lib/storage/read-metadata-document.ts";

const NAMESPACE = 84532;
const AR_URI = "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("readMetadataDocument", () => {
  it("http URI causes no request", async () => {
    let calls = 0;
    const previous = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("nope", { status: 200 });
    }) as typeof fetch;

    try {
      const text = await readMetadataDocument("http://example.invalid/meta.json", NAMESPACE);
      assert.equal(text, null);
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("https URI causes no request", async () => {
    let calls = 0;
    const previous = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("nope", { status: 200 });
    }) as typeof fetch;

    try {
      const text = await readMetadataDocument("https://example.invalid/meta.json", NAMESPACE);
      assert.equal(text, null);
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("abandons a body over the limit while streaming", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = (async () => {
      const chunk = new Uint8Array(METADATA_DOCUMENT_MAX_BYTES / 2 + 1);
      chunk.fill(0x61);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    try {
      const text = await readMetadataDocument(AR_URI, NAMESPACE);
      assert.equal(text, null);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("abandons a body that never ends at the time limit", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const tick = () => {
            if (signal?.aborted) {
              controller.error(signal.reason ?? new Error("aborted"));
              return;
            }
            controller.enqueue(new Uint8Array([0x61]));
            setTimeout(tick, 50);
          };
          tick();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    try {
      const started = Date.now();
      const text = await readMetadataDocument(AR_URI, NAMESPACE);
      const elapsed = Date.now() - started;
      assert.equal(text, null);
      assert.ok(elapsed < 15_000, `expected time limit, elapsed=${elapsed}`);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("returns text for a bounded ar:// document", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"ok":true}', { status: 200 })) as typeof fetch;

    try {
      const text = await readMetadataDocument(AR_URI, NAMESPACE);
      assert.equal(text, '{"ok":true}');
    } finally {
      globalThis.fetch = previous;
    }
  });
});
