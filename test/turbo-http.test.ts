import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  callTurboFetch,
  decodeTurboSubmitBody,
  TURBO_POST_TIMEOUT_FLOOR_MS,
  TURBO_REQUEST_TIMEOUT_MS,
  turboGetBalance,
  turboGetFree,
  turboGetInfo,
  turboGetPriceBytes,
  turboGetPriceToken,
  turboGetTxStatus,
  turboGetUploadInfo,
  turboPostDataItem,
  turboPostTimeoutMs,
  turboSubmitDeposit,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  turboFixtureBalance,
  turboFixtureFree,
  turboFixtureInfo,
  turboFixturePriceBytes,
  turboFixturePriceToken,
  turboFixtureSubmitCredited,
  turboFixtureSubmitCreditedEthereum,
  turboFixtureSubmitCreditedSolana,
  turboFixtureTxStatusFinalized,
  turboFixtureUploadInfo,
  turboSubmitBody,
} from "./fixtures/turbo/index";

function recordedFetch(
  handler: (url: string, method: string, body?: string | Uint8Array) => {
    status: number;
    body: string;
  },
): TurboFetch {
  return async (input, init) => {
    const res = handler(
      String(input),
      (init?.method ?? "GET").toUpperCase(),
      init?.body,
    );
    return {
      status: res.status,
      text: async () => res.body,
      arrayBuffer: async () => {
        const bytes = new TextEncoder().encode(res.body);
        return bytes.slice().buffer as ArrayBuffer;
      },
    };
  };
}

/** Payer / Turbo credit owner — matches recorded sandbox `destinationAddress`. */
const PAYER = "0x5fdC43c766dad69916eD4720a488e2a275B2cc40";

describe("turbo-http recorded responses", () => {
  const paymentBase = "https://payment.test/v1";
  const uploadBase = "https://upload.test/v1";

  it("submit credited / pending / failed / not-found / protocol", async () => {
    const credited = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x1",
      creditAddress: PAYER,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("creditedTransaction", {
            transactionId: "0x1",
            destinationAddress: PAYER,
            message: "Transaction credited",
          }),
        ),
      })),
    });
    assert.equal(credited.kind, "creditedTransaction");

    const pending = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x2",
      creditAddress: PAYER,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("pendingTransaction", {
            transactionId: "0x2",
            destinationAddress: PAYER,
          }),
        ),
      })),
    });
    assert.equal(pending.kind, "pendingTransaction");

    const failed = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x3",
      creditAddress: PAYER,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("failedTransaction", {
            transactionId: "0x3",
            destinationAddress: PAYER,
          }),
        ),
      })),
    });
    assert.equal(failed.kind, "failedTransaction");

    const missing = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x4",
      creditAddress: PAYER,
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(missing.kind, "notFound");

    // Guessed flat status is protocol, not a variant.
    const guessed = decodeTurboSubmitBody(
      JSON.stringify({ status: "creditedTransaction" }),
      { txId: "0x1", creditAddress: PAYER },
    );
    assert.equal(guessed.kind, "protocol");
    if (guessed.kind === "protocol") assert.ok(guessed.detail.length > 0);

    // Credited to another credit-owner address is protocol.
    const wrongDest = decodeTurboSubmitBody(
      JSON.stringify(
        turboSubmitBody("creditedTransaction", {
          transactionId: "0x1",
          destinationAddress: "0x0000000000000000000000000000000000000001",
        }),
      ),
      { txId: "0x1", creditAddress: PAYER },
    );
    assert.equal(wrongDest.kind, "protocol");

    // failedTransaction may name a different destination (funds went elsewhere).
    const failedElsewhere = decodeTurboSubmitBody(
      JSON.stringify(
        turboSubmitBody("failedTransaction", {
          transactionId: "0x1",
          destinationAddress: "0x0000000000000000000000000000000000000001",
        }),
      ),
      { txId: "0x1", creditAddress: PAYER },
    );
    assert.equal(failedElsewhere.kind, "failedTransaction");

    // Recorded sandbox credited bodies (live deposits, all three namespaces).
    const baseLive = decodeTurboSubmitBody(
      JSON.stringify(turboFixtureSubmitCredited),
      {
        txId: "0xa810ea17d7163c82c836dbb7e0857f91856362cd31bd9fff9d414b0533a7fd29",
        creditAddress: PAYER,
      },
    );
    assert.equal(baseLive.kind, "creditedTransaction");

    const ethPayer = "0xfD9cC329Ebdd11A54ff504eDD82B49f4303a0790";
    const ethLive = decodeTurboSubmitBody(
      JSON.stringify(turboFixtureSubmitCreditedEthereum),
      {
        txId: "0x8c042a3f4c30e8ed5cd1316e6a911c9510e0fd04d6d1bf7cdedc5cb7deee5ec5",
        creditAddress: ethPayer,
      },
    );
    assert.equal(ethLive.kind, "creditedTransaction");

    const solPayer = "H6L7xE1YtRKDHYP4LCP9ZFphA1bdg1HfBWsEhS9BYeyu";
    const solLive = decodeTurboSubmitBody(
      JSON.stringify(turboFixtureSubmitCreditedSolana),
      {
        txId: "3RWQaSbGentwCPQUWaNqkavFZVb92vpqf94PJ11zUAPPtXxWALz6SVJA7U1CqbZVhShreAZFZM2GZrt1rmyNS5N1",
        creditAddress: solPayer,
      },
    );
    assert.equal(solLive.kind, "creditedTransaction");
  });

  it("submit ignores unknown top-level keys beside the variant", () => {
    const withExtra = decodeTurboSubmitBody(
      JSON.stringify({
        ...turboSubmitBody("creditedTransaction", {
          transactionId: "0x1",
          destinationAddress: PAYER,
          message: "Transaction credited",
        }),
        providerExtra: { ignored: true },
        another: "also ignored",
      }),
      { txId: "0x1", creditAddress: PAYER },
    );
    assert.equal(withExtra.kind, "creditedTransaction");
  });

  it("submit protocol carries HTTP status and a bounded body excerpt", async () => {
    // Missing destinationAddress inside the variant → protocol (not extra keys).
    const body = JSON.stringify({
      creditedTransaction: { transactionId: "0x1" },
      message: "Transaction credited",
      extra: true,
    });
    const protocol = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x1",
      creditAddress: PAYER,
      fetchImpl: recordedFetch(() => ({ status: 200, body })),
    });
    assert.equal(protocol.kind, "protocol");
    if (protocol.kind === "protocol") {
      assert.equal(protocol.status, 200);
      assert.ok(protocol.detail.includes("creditedTransaction"));
      assert.ok(protocol.detail.length <= 500 + 1);
    }
  });

  it("post 200 / 202 with and without body / 402 / 413", async () => {
    const ok = await turboPostDataItem({
      uploadBase,
      token: "base-eth",
      bytes: new Uint8Array([1]),
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ id: "abc" }),
      })),
    });
    assert.equal(ok.kind, "ok");

    const acceptedBody = await turboPostDataItem({
      uploadBase,
      token: "base-eth",
      bytes: new Uint8Array([1]),
      fetchImpl: recordedFetch(() => ({
        status: 202,
        body: JSON.stringify({ id: "abc" }),
      })),
    });
    assert.equal(acceptedBody.kind, "accepted");

    const acceptedEmpty = await turboPostDataItem({
      uploadBase,
      token: "base-eth",
      bytes: new Uint8Array([1]),
      fetchImpl: recordedFetch(() => ({ status: 202, body: "" })),
    });
    assert.equal(acceptedEmpty.kind, "accepted");

    const pay = await turboPostDataItem({
      uploadBase,
      token: "base-eth",
      bytes: new Uint8Array([1]),
      fetchImpl: recordedFetch(() => ({ status: 402, body: "" })),
    });
    assert.equal(pay.kind, "paymentRequired");

    const big = await turboPostDataItem({
      uploadBase,
      token: "base-eth",
      bytes: new Uint8Array([1]),
      fetchImpl: recordedFetch(() => ({ status: 413, body: "" })),
    });
    assert.equal(big.kind, "tooLarge");
  });

  it("status exists and absent; empty body is protocol", async () => {
    const exists = await turboGetTxStatus({
      uploadBase,
      id: "abc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixtureTxStatusFinalized),
      })),
    });
    assert.equal(exists.kind, "exists");

    const absent = await turboGetTxStatus({
      uploadBase,
      id: "missing",
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(absent.kind, "absent");

    const empty = await turboGetTxStatus({
      uploadBase,
      id: "empty",
      fetchImpl: recordedFetch(() => ({ status: 200, body: "" })),
    });
    assert.equal(empty.kind, "protocol");
  });

  it("balance / free / price / info from sandbox fixtures", async () => {
    const bal = await turboGetBalance({
      paymentBase,
      token: "base-eth",
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixtureBalance),
      })),
    });
    assert.equal(bal.kind, "balance");
    if (bal.kind === "balance") assert.equal(bal.winc, 10n);

    const zero = await turboGetBalance({
      paymentBase,
      token: "base-eth",
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({ status: 404, body: "User Not Found" })),
    });
    assert.equal(zero.kind, "zero");

    const free = await turboGetFree({
      paymentBase,
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixtureFree),
      })),
    });
    assert.equal(free.kind, "free");
    if (free.kind === "free") assert.equal(free.bytes, 104857600n);

    const unlimited = await turboGetFree({
      paymentBase,
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ bytesRemaining: null }),
      })),
    });
    assert.equal(unlimited.kind, "unlimited");

    // Old alias field is protocol.
    const oldFree = await turboGetFree({
      paymentBase,
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ bytes: "99" }),
      })),
    });
    assert.equal(oldFree.kind, "protocol");

    const bytes = await turboGetPriceBytes({
      paymentBase,
      bytes: 1024,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixturePriceBytes),
      })),
    });
    assert.equal(bytes.kind, "price");
    if (bytes.kind === "price") {
      assert.equal(bytes.winc, BigInt(turboFixturePriceBytes.winc));
    }

    const token = await turboGetPriceToken({
      paymentBase,
      token: "base-eth",
      amountBaseUnits: 1n,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixturePriceToken),
      })),
    });
    assert.equal(token.kind, "price");

    const info = await turboGetInfo({
      paymentBase,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixtureInfo),
      })),
    });
    assert.equal(info.kind, "info");
    if (info.kind === "info") {
      assert.equal(
        info.addresses["base-eth"],
        turboFixtureInfo.addresses["base-eth"],
      );
    }

    const uploadInfo = await turboGetUploadInfo({
      uploadBase,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(turboFixtureUploadInfo),
      })),
    });
    assert.equal(uploadInfo.kind, "info");
    if (uploadInfo.kind === "info") {
      assert.equal(
        uploadInfo.freeUploadLimitBytes,
        turboFixtureUploadInfo.freeUploadLimitBytes,
      );
    }

    const uploadMissing = await turboGetUploadInfo({
      uploadBase,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ version: "0.2.0" }),
      })),
    });
    assert.equal(uploadMissing.kind, "protocol");
  });
});

describe("turbo-http timeout policy", () => {
  it("callTurboFetch maps a hung fetch to unavailable detail timeout", async () => {
    const hung: TurboFetch = () => new Promise(() => {});
    const started = Date.now();
    const got = await callTurboFetch(hung, "https://example.test/x", { method: "GET" }, 40);
    assert.ok(Date.now() - started < 2_000, "bound must fire well under the hang");
    assert.deepEqual(got, { kind: "unavailable", detail: "timeout" });
  });

  it("POST bound scales with item size; request bound is the shared GET/submit figure", () => {
    assert.equal(TURBO_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(TURBO_POST_TIMEOUT_FLOOR_MS, 30_000);
    assert.ok(turboPostTimeoutMs(6 * 1024 * 1024) > TURBO_POST_TIMEOUT_FLOOR_MS);
    assert.equal(turboPostTimeoutMs(0), TURBO_POST_TIMEOUT_FLOOR_MS);
  });

  it("source: every Turbo fetch goes through callTurboFetch with the policy bound", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(process.cwd(), "lib/storage/turbo-http.ts"),
      "utf8",
    );
    assert.match(src, /export async function callTurboFetch/);
    assert.match(src, /TURBO_REQUEST_TIMEOUT_MS/);
    assert.match(src, /turboPostTimeoutMs\(args\.bytes\.byteLength\)/);
    // Nine product call sites: balance, free, price bytes, price token, info,
    // upload info, submit, post, status — each via callTurboFetch.
    const calls = src.match(/await callTurboFetch\(/g) ?? [];
    assert.equal(calls.length, 9, `expected 9 callTurboFetch sites, got ${calls.length}`);
    // No bare fetchImpl( outside callTurboFetch's own body.
    const bare = [
      ...src.matchAll(/await fetchImpl\(/g),
    ].filter((m) => {
      const before = src.slice(Math.max(0, m.index! - 80), m.index!);
      return !before.includes("Promise.race");
    });
    assert.equal(bare.length, 0, "endpoint bodies must not call fetchImpl directly");
  });
});
