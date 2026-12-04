import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decodeTurboSubmitBody,
  turboGetBalance,
  turboGetFree,
  turboGetInfo,
  turboGetPriceBytes,
  turboGetPriceToken,
  turboGetTxStatus,
  turboGetUploadInfo,
  turboPostDataItem,
  turboSubmitDeposit,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  turboFixtureBalance,
  turboFixtureFree,
  turboFixtureInfo,
  turboFixturePriceBytes,
  turboFixturePriceToken,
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

const DEST = "0x9B13eb5096264B12532b8C648Eba4A662b4078ce";

describe("turbo-http recorded responses", () => {
  const paymentBase = "https://payment.test/v1";
  const uploadBase = "https://upload.test/v1";

  it("submit credited / pending / failed / not-found / protocol", async () => {
    const credited = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x1",
      destinationAddress: DEST,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("creditedTransaction", {
            transactionId: "0x1",
            destinationAddress: DEST,
          }),
        ),
      })),
    });
    assert.equal(credited.kind, "creditedTransaction");

    const pending = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x2",
      destinationAddress: DEST,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("pendingTransaction", {
            transactionId: "0x2",
            destinationAddress: DEST,
          }),
        ),
      })),
    });
    assert.equal(pending.kind, "pendingTransaction");

    const failed = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x3",
      destinationAddress: DEST,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify(
          turboSubmitBody("failedTransaction", {
            transactionId: "0x3",
            destinationAddress: DEST,
          }),
        ),
      })),
    });
    assert.equal(failed.kind, "failedTransaction");

    const missing = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x4",
      destinationAddress: DEST,
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(missing.kind, "notFound");

    // Guessed flat status is protocol, not a variant.
    const guessed = decodeTurboSubmitBody(
      JSON.stringify({ status: "creditedTransaction" }),
      { txId: "0x1", destinationAddress: DEST },
    );
    assert.equal(guessed.kind, "protocol");

    // Credited to another destination is protocol (not credited).
    const wrongDest = decodeTurboSubmitBody(
      JSON.stringify(
        turboSubmitBody("creditedTransaction", {
          transactionId: "0x1",
          destinationAddress: "0x0000000000000000000000000000000000000001",
        }),
      ),
      { txId: "0x1", destinationAddress: DEST },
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
      { txId: "0x1", destinationAddress: DEST },
    );
    assert.equal(failedElsewhere.kind, "failedTransaction");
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
