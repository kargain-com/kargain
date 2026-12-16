import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveGatewayUrlSequence,
  resolveMediaLinkHref,
} from "../lib/storage/media-link.ts";
import { gatewayUrlsForMedia } from "../lib/storage/ar-gateway.ts";
import { storageServiceRow } from "../lib/storage/storage-service-rows.ts";

const TX = "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw";
const MAINNET_GATEWAYS = storageServiceRow("turbo-ardrive").readGateways.map((g) =>
  g.replace(/\/$/, ""),
);
const MAINNET_URLS = MAINNET_GATEWAYS.map((g) => `${g}/${TX}`);

function mockFetch(
  handler: (url: string) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url);
  }) as typeof fetch;
}

describe("resolveMediaLinkHref", () => {
  it("returns null for named absences without fetching", async () => {
    let calls = 0;
    const href = await resolveMediaLinkHref(
      { kind: "absent", reason: "unsupported_form" },
      {
        fetch: mockFetch(() => {
          calls += 1;
          return new Response(null, { status: 200 });
        }),
      },
    );
    assert.equal(href, null);
    assert.equal(calls, 0);
  });

  it("moves to the second gateway when the first returns 404", async () => {
    const seen: string[] = [];
    const href = await resolveGatewayUrlSequence(MAINNET_URLS, {
      fetch: mockFetch((url) => {
        seen.push(url);
        if (url === MAINNET_URLS[0]) return new Response(null, { status: 404 });
        return new Response("ok", { status: 200 });
      }),
    });
    assert.equal(href, MAINNET_URLS[1]);
    assert.deepEqual(seen, MAINNET_URLS);
  });

  it("moves to the second gateway when the first times out", async () => {
    const seen: string[] = [];
    const href = await resolveGatewayUrlSequence(MAINNET_URLS, {
      timeoutMs: 20,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        seen.push(url);
        if (url === MAINNET_URLS[0]) {
          await new Promise<never>((_, reject) => {
            const signal = init?.signal;
            if (signal == null) {
              reject(new Error("missing abort signal"));
              return;
            }
            if (signal.aborted) {
              reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            signal.addEventListener("abort", () => {
              reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(href, MAINNET_URLS[1]);
    assert.deepEqual(seen, MAINNET_URLS);
  });

  it("returns null when every gateway fails", async () => {
    const href = await resolveGatewayUrlSequence(MAINNET_URLS, {
      fetch: mockFetch(() => new Response(null, { status: 503 })),
    });
    assert.equal(href, null);
  });

  it("uses the sandbox row for a Solana namespace reference", async () => {
    const ref = {
      kind: "arweave" as const,
      namespace: 2_000_040_168,
      id: TX,
    };
    assert.deepEqual(gatewayUrlsForMedia(ref), [`https://ar-io.dev/${TX}`]);
    const href = await resolveMediaLinkHref(ref, {
      fetch: mockFetch(() => new Response("ok", { status: 200 })),
    });
    assert.equal(href, `https://ar-io.dev/${TX}`);
  });
});
