import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, it } from "node:test";

import { createData, DataItem } from "@dha-team/arbundles/web";

import { createThrowawayDataItemSigner } from "@/lib/storage/data-item-signers";
import {
  buildStorageItemTags,
  formatStorageUploadError,
  kargainStorageTags,
  paidWincForSignedItems,
  runStorageUploadJob,
  storageBackoffMs,
  StorageUploadRefusal,
  type StorageUploadItem,
  type StorageUploadSession,
} from "@/lib/storage/storage-upload";
import { StorageDepositRefusal } from "@/lib/storage/storage-deposit";
import { planStorageUpload } from "@/lib/storage/storage-upload-plan";
import type { TurboFetch } from "@/lib/storage/turbo-http";
import { PASSPORT_IMAGE_TARGET_MAX_BYTES } from "@/lib/passport/passport-image-encode-plan";
import {
  turboFixtureUploadInfo,
  turboFixtureUploadInfoProduction,
} from "./fixtures/turbo/index";
import type { ActiveAccount } from "@/lib/web3/active-account";
import { commercialActive } from "@/lib/web3/commercial-active";

const PAYER = "0x0000000000000000000000000000000000000001" as const;

function ed25519TestSigner() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const publicKeyBytes = Buffer.from(jwk.x as string, "base64url");
  return {
    publicKey: publicKeyBytes,
    signatureType: 2,
    signatureLength: 64,
    ownerLength: 32,
    sign: async (message: Uint8Array) =>
      new Uint8Array(nodeSign(null, Buffer.from(message), privateKey)),
  };
}

type PostAnswer =
  | { status: 200 | 202 | 402 | 413 | 400 | 503; body?: string }
  | "network";

function fakeTurbo(opts: {
  freeBytes: bigint;
  posts: PostAnswer[];
  statusAnswers?: Array<number>;
  /** Upload `/info` per-item free ceiling; default = sandbox fixture. */
  freeUploadLimitBytes?: number;
  /** Spendable Turbo `winc`; omit / 0 → 404 zero balance. */
  balanceWinc?: bigint;
}) {
  const posted: Uint8Array[] = [];
  const statusAsked: string[] = [];
  const statuses = [...(opts.statusAnswers ?? [])];
  const posts = [...opts.posts];
  const freeUploadLimitBytes =
    opts.freeUploadLimitBytes ?? turboFixtureUploadInfo.freeUploadLimitBytes;
  const fetchImpl: TurboFetch = async (url, init) => {
    const text = (s: string) => async () => s;
    const reply = (status: number, body = "") => ({
      status,
      text: text(body),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    if (url.includes("/price/bytes/")) {
      return reply(200, JSON.stringify({ winc: "100" }));
    }
    if (url.includes("/account/free")) {
      return reply(
        200,
        JSON.stringify({ bytesRemaining: Number(opts.freeBytes) }),
      );
    }
    if (url.includes("/account/balance/")) {
      const winc = opts.balanceWinc ?? 0n;
      if (winc <= 0n) return reply(404, JSON.stringify({ error: "not_found" }));
      return reply(200, JSON.stringify({ winc: winc.toString() }));
    }
    // Upload-service `/info` carries the per-item free ceiling.
    if (
      url.includes("upload") &&
      (url.endsWith("/info") || url.includes("/info?"))
    ) {
      return reply(
        200,
        JSON.stringify({
          ...turboFixtureUploadInfo,
          freeUploadLimitBytes,
          freeTier: {
            ...turboFixtureUploadInfo.freeTier,
            maxItemBytes: freeUploadLimitBytes,
          },
        }),
      );
    }
    if (url.endsWith("/status")) {
      statusAsked.push(url);
      return reply(
        statuses.shift() ?? 404,
        JSON.stringify({ status: "CONFIRMED" }),
      );
    }
    if (url.includes("/tx/") && init?.method === "POST") {
      posted.push(init.body as Uint8Array);
      const next = posts.shift() ?? { status: 200 };
      if (next === "network") throw new TypeError("network");
      return reply(next.status, next.body ?? "");
    }
    return reply(404);
  };
  return { fetchImpl, posted, statusAsked };
}

function session(fetchImpl: TurboFetch): StorageUploadSession {
  const stack = commercialActive(84532);
  assert.ok(stack);
  const planned = planStorageUpload(stack);
  assert.equal(planned.ok, true);
  if (!planned.ok) throw new Error("plan");
  const account: ActiveAccount = {
    status: "connected",
    vm: "evm",
    address: PAYER,
    namespace: stack.namespace,
    chainId: 84532,
  };
  return {
    stack,
    plan: planned.plan,
    account,
    depositPorts: { fetchImpl },
  };
}

const noSleep = async () => {};

function ports(signed: { count: number }) {
  return {
    sleep: noSleep,
    createSigner: async () => {
      signed.count++;
      return { ok: true as const, signer: ed25519TestSigner() };
    },
  };
}

const item = (text: string) => ({
  data: new TextEncoder().encode(text),
  contentType: "text/plain",
});

describe("storage upload job", () => {
  it("tags: Content-Type always, caller tags preserved, caller Content-Type wins", () => {
    assert.deepEqual(buildStorageItemTags({ ...item("a"), tags: kargainStorageTags({ type: "x" }) }), [
      { name: "Content-Type", value: "text/plain" },
      { name: "app", value: "kargain" },
      { name: "type", value: "x" },
    ]);
    assert.deepEqual(
      buildStorageItemTags({
        ...item("a"),
        tags: [{ name: "content-type", value: "image/png" }],
      }),
      [{ name: "content-type", value: "image/png" }],
    );
  });

  it("signs once, posts photos then metadata as top-level items, ids equal signed ids", async () => {
    const turbo = fakeTurbo({ freeBytes: 10n ** 12n, posts: [] });
    const count = { count: 0 };
    const result = await runStorageUploadJob({
      session: session(turbo.fetchImpl),
      photos: [item("photo-1"), item("photo-2")],
      buildItems: (photoUris) => [item(JSON.stringify(photoUris))],
      ports: ports(count),
    });
    assert.equal(count.count, 1);
    assert.equal(turbo.posted.length, 3, "two photos then metadata");
    assert.equal(result.photoUris.length, 2);
    assert.equal(result.uris.length, 1);
    assert.equal(result.creditPath, "free");
    const photo0 = new DataItem(Buffer.from(turbo.posted[0]!));
    const photo1 = new DataItem(Buffer.from(turbo.posted[1]!));
    assert.equal(result.photoUris[0], `ar://${photo0.id}`);
    assert.equal(result.photoUris[1], `ar://${photo1.id}`);
    assert.equal(photo0.tags.some((t) => t.name === "Bundle-Format"), false);
    const meta = new DataItem(Buffer.from(turbo.posted[2]!));
    assert.equal(result.uris[0], `ar://${meta.id}`);
    assert.deepEqual(JSON.parse(Buffer.from(meta.rawData).toString()), result.photoUris);
  });

  it("encoder ceiling plus signed-item overhead fits both rows' free limits", async () => {
    const throwaway = await createThrowawayDataItemSigner();
    assert.equal(throwaway.ok, true);
    if (!throwaway.ok) return;
    try {
      // Same path as passport photos: webp + kargainStorageTags → buildStorageItemTags.
      const photo: StorageUploadItem = {
        data: new Uint8Array(PASSPORT_IMAGE_TARGET_MAX_BYTES),
        contentType: "image/webp",
        tags: kargainStorageTags({ type: "passport-photo" }),
      };
      const item = createData(photo.data, throwaway.value.signer, {
        tags: buildStorageItemTags(photo),
      });
      await item.sign(throwaway.value.signer);
      const signed = item.getRaw().byteLength;
      const productionLimit =
        turboFixtureUploadInfoProduction.freeUploadLimitBytes;
      assert.ok(
        signed <= productionLimit,
        `signed ${signed} must fit production freeUploadLimitBytes ${productionLimit}`,
      );
      assert.ok(
        signed <= turboFixtureUploadInfo.freeUploadLimitBytes,
        `signed ${signed} must fit sandbox freeUploadLimitBytes ${turboFixtureUploadInfo.freeUploadLimitBytes}`,
      );
    } finally {
      throwaway.value.dispose();
    }
  });

  it("refuses a photo whose signed size exceeds freeUploadLimitBytes", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      freeUploadLimitBytes: 40,
      posts: [],
    });
    await assert.rejects(
      runStorageUploadJob({
        session: session(turbo.fetchImpl),
        photos: [item("photo-bytes-over-tiny-free-ceiling")],
        buildItems: () => [item("m")],
        ports: ports({ count: 0 }),
      }),
      (err) =>
        err instanceof StorageUploadRefusal &&
        err.uploadCause === "photo_over_free_limit",
    );
    assert.equal(turbo.posted.length, 0);
  });

  it("402 on a throwaway photo refuses without calling the deposit owner", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      // First post is the photo — force 402; deposit must not run.
      posts: [{ status: 402 }],
    });
    await assert.rejects(
      runStorageUploadJob({
        session: session(turbo.fetchImpl),
        photos: [item("p")],
        buildItems: () => [item("m")],
        ports: ports({ count: 0 }),
      }),
      (err) =>
        err instanceof StorageUploadRefusal &&
        err.uploadCause === "photo_payment_required",
    );
    assert.equal(turbo.posted.length, 1);
  });

  it("paidWincForSignedItems: free only within per-item limit and bytesRemaining", () => {
    const items = [
      { bytes: new Uint8Array(100), priceWinc: 10n },
      { bytes: new Uint8Array(200), priceWinc: 20n },
      { bytes: new Uint8Array(50), priceWinc: 5n },
    ];
    assert.equal(
      paidWincForSignedItems(
        items,
        { kind: "info", freeUploadLimitBytes: 150 },
        { kind: "free", bytes: 1000n },
      ),
      20n,
      "item over per-item limit is paid",
    );
    assert.equal(
      paidWincForSignedItems(
        items,
        { kind: "info", freeUploadLimitBytes: 1000 },
        { kind: "free", bytes: 120n },
      ),
      25n,
      "items beyond bytesRemaining are paid",
    );
    assert.equal(
      paidWincForSignedItems(
        items,
        { kind: "info", freeUploadLimitBytes: 1000 },
        { kind: "unlimited" },
      ),
      0n,
    );
    assert.equal(
      paidWincForSignedItems(items, { kind: "unavailable" }, { kind: "unlimited" }),
      35n,
      "unknown upload info → nothing free",
    );
  });

  it("item over freeUploadLimitBytes deposits even when bytesRemaining covers the job", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      freeUploadLimitBytes: 80,
      posts: [],
    });
    await assert.rejects(
      runStorageUploadJob({
        session: session(turbo.fetchImpl),
        buildItems: () => [item("metadata-over-free-ceiling-xxxxxxxx")],
        ports: ports({ count: 0 }),
      }),
      (err) => err instanceof StorageDepositRefusal,
      "paid path reaches the deposit owner",
    );
  });

  it("refuses an oversized item before signing anything", async () => {
    const turbo = fakeTurbo({ freeBytes: 10n ** 12n, posts: [] });
    const s = session(turbo.fetchImpl);
    const count = { count: 0 };
    await assert.rejects(
      runStorageUploadJob({
        session: s,
        buildItems: () => [],
        photos: [
          {
            data: new Uint8Array(s.plan.maxSingleRequestBytes + 1),
            contentType: "image/jpeg",
          },
        ],
        ports: ports(count),
      }),
      (err) =>
        err instanceof StorageUploadRefusal && err.uploadCause === "item_too_large",
    );
    assert.equal(count.count, 0, "nothing signed");
    assert.equal(turbo.posted.length, 0);
  });

  it("retry: asks status first and does not re-post when the service holds the item", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      posts: ["network"],
      statusAnswers: [200],
    });
    await runStorageUploadJob({
      session: session(turbo.fetchImpl),
      buildItems: () => [item("m")],
      ports: ports({ count: 0 }),
    });
    assert.equal(turbo.posted.length, 1);
    assert.equal(turbo.statusAsked.length, 1);
  });

  it("retry: posts the same bytes again only when status says absent", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      posts: [{ status: 503 }, { status: 200 }],
      statusAnswers: [404],
    });
    await runStorageUploadJob({
      session: session(turbo.fetchImpl),
      buildItems: () => [item("m")],
      ports: ports({ count: 0 }),
    });
    assert.equal(turbo.posted.length, 2);
    assert.deepEqual(turbo.posted[0], turbo.posted[1]);
    assert.equal(turbo.statusAsked.length, 1);
  });

  it("202 is confirmed through status before the job moves on", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      posts: [{ status: 202 }],
      statusAnswers: [200],
    });
    await runStorageUploadJob({
      session: session(turbo.fetchImpl),
      buildItems: () => [item("m")],
      ports: ports({ count: 0 }),
    });
    assert.equal(turbo.posted.length, 1);
    assert.equal(turbo.statusAsked.length, 1);
  });

  it("402 asks the deposit owner for the remaining items before posting again", async () => {
    const turbo = fakeTurbo({
      freeBytes: 10n ** 12n,
      posts: [{ status: 402 }],
    });
    // No record store / Web Locks in Node: the owner refuses by name, which
    // proves the 402 reached it instead of ending the job as a plain failure.
    await assert.rejects(
      runStorageUploadJob({
        session: session(turbo.fetchImpl),
        buildItems: () => [item("m")],
        ports: ports({ count: 0 }),
      }),
      (err) => err instanceof StorageDepositRefusal,
    );
    assert.equal(turbo.posted.length, 1);
  });

  it("backoff doubles from 1 s and caps at 15 s", () => {
    assert.equal(storageBackoffMs(0), 1_000);
    assert.equal(storageBackoffMs(10), 15_000);
  });

  it("credit loop: retry re-enters ensure immediately (no credit_wait)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(process.cwd(), "lib/storage/storage-upload.ts"),
      "utf8",
    );
    // retry continues before any credit_wait emission in the same branch.
    assert.match(
      src,
      /\/\/ One send already ran and cleared without credit — decide again immediately\.\n\s*if \(result\.kind === "retry"\) continue;\n\s*\/\/ pending: deposit resolving/,
      "retry must continue the ensure loop before the credit_wait branch",
    );
  });

  it("generic errors never leak their message", () => {
    assert.equal(
      formatStorageUploadError(new Error("402 secret internals")),
      "Upload failed. Please try again.",
    );
    assert.match(
      formatStorageUploadError(new StorageUploadRefusal("item_too_large")),
      /10 MB/,
    );
  });
});
