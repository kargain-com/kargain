import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  turboGetBalance,
  turboGetInfo,
  turboGetPriceBytes,
  turboGetPriceToken,
  turboGetTxStatus,
  turboPostDataItem,
  turboSubmitDeposit,
  type TurboFetch,
} from "@/lib/storage/turbo-http";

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

describe("turbo-http recorded responses", () => {
  const paymentBase = "https://payment.test/v1";
  const uploadBase = "https://upload.test/v1";

  it("submit credited / pending / failed / not-found", async () => {
    const credited = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x1",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ status: "creditedTransaction" }),
      })),
    });
    assert.equal(credited.kind, "creditedTransaction");

    const pending = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x2",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ status: "pendingTransaction" }),
      })),
    });
    assert.equal(pending.kind, "pendingTransaction");

    const failed = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x3",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ status: "failedTransaction" }),
      })),
    });
    assert.equal(failed.kind, "failedTransaction");

    const missing = await turboSubmitDeposit({
      paymentBase,
      token: "base-eth",
      txId: "0x4",
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(missing.kind, "notFound");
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

  it("status exists and absent", async () => {
    const exists = await turboGetTxStatus({
      uploadBase,
      id: "abc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ status: "FINALIZED" }),
      })),
    });
    assert.equal(exists.kind, "exists");

    const absent = await turboGetTxStatus({
      uploadBase,
      id: "missing",
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(absent.kind, "absent");
  });

  it("balance / price / info", async () => {
    const bal = await turboGetBalance({
      paymentBase,
      token: "base-eth",
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ winc: "10" }),
      })),
    });
    assert.equal(bal.kind, "balance");
    if (bal.kind === "balance") assert.equal(bal.winc, 10n);

    const zero = await turboGetBalance({
      paymentBase,
      token: "base-eth",
      address: "0xabc",
      fetchImpl: recordedFetch(() => ({ status: 404, body: "" })),
    });
    assert.equal(zero.kind, "zero");

    const bytes = await turboGetPriceBytes({
      paymentBase,
      bytes: 100,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ winc: "42" }),
      })),
    });
    assert.equal(bytes.kind, "price");

    const token = await turboGetPriceToken({
      paymentBase,
      token: "base-eth",
      amountBaseUnits: 1n,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({ winc: "13" }),
      })),
    });
    assert.equal(token.kind, "price");

    const info = await turboGetInfo({
      paymentBase,
      fetchImpl: recordedFetch(() => ({
        status: 200,
        body: JSON.stringify({
          addresses: {
            "base-eth": "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
          },
        }),
      })),
    });
    assert.equal(info.kind, "info");
  });
});
