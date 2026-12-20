/**
 * Offline provider-canary verdicts on recorded responses of the real services,
 * run through the product transports. Planted drift must go red, and the red
 * finding must render into the maintainer issue body.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { INDEXER_STATUS_FRESHNESS_MS } from "@/lib/architecture/provider-canaries/indexer-liveness-bound";
import {
  CANARY_ISSUE_TITLE,
  INDEXER_LIVENESS_ISSUE_COPY,
  LIVENESS_ISSUE_TITLE,
  PROVIDER_CANARY_ISSUE_COPY,
  findingsFingerprint,
  planIssueAction,
  renderIssueBody,
} from "@/lib/architecture/provider-canaries/issue-body";
import type {
  Finding,
  IssueContext,
} from "@/lib/architecture/provider-canaries/types";
import {
  runChainBlockTimeCanary,
  runIndexerLivenessCanary,
  runMetadataStatusCanary,
  runReadGatewayCanary,
  SETTLED_GATEWAY_CANARY_DOCUMENT_ID,
} from "@/lib/architecture/provider-canaries/run";
import {
  verdictChainlinkFeed,
  verdictCoinGecko,
  verdictEvmRpc,
  verdictEvmRpcRegistry,
  verdictGateway,
  verdictHttpProbe,
  verdictIndexerLiveness,
  verdictLayerZeroWire,
  verdictMetadataStatus,
  verdictNonEmpty,
  verdictPhoton,
  verdictTurboDeposit,
  verdictTurboPrice,
  verdictTurboUploadLimit,
  verdictVincent,
  type IndexerStatusChain,
} from "@/lib/architecture/provider-canaries/verdicts";
import {
  matchProviderBase,
  PROVIDERS,
} from "@/lib/architecture/providers";
import { summarizePendingCaptureHealth } from "@/lib/metadata-capture/pending-capture-health";
import type { PendingUri } from "@/lib/metadata-capture/pending-uri";
import {
  METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
  METADATA_CAPTURE_STALE_AFTER_MS,
} from "@/lib/metadata-capture/pass-timing";
import { fetchProvenDocument } from "@/lib/metadata-capture/run-pass";
import { maxSignedPassportPhotoBytes } from "@/lib/passport/passport-photo-item";
import {
  STORAGE_EPHEMERAL_RETENTION_MS,
  STORAGE_SERVICES,
} from "@/lib/storage/storage-service-rows";
import {
  turboGetInfo,
  turboGetPriceBytes,
  turboGetPriceToken,
  turboGetUploadInfo,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  commercialEip155Ids,
  requireEvmCommercialActive,
} from "@/lib/web3/commercial-active";
import { SEPOLIA_CHAIN_ID } from "@/lib/web3/sepolia-addresses";
import { ETHEREUM_SEPOLIA_CHAIN_ID } from "@/lib/web3/sepolia-addresses";

import {
  readHarnessPassport,
  RECORDED_IDS,
} from "./fixtures/ar-gateway-metadata/index.ts";
import {
  providerFixtureChainlinkNative,
  providerFixtureEthChainId,
  providerFixtureMetadataStatus,
  providerFixtureMetadataStatusLocal,
  providerFixturePonderReady200,
  providerFixturePonderReady503,
  providerFixturePonderStatusLocal,
} from "./fixtures/providers/index.ts";
import {
  turboFixtureInfo,
  turboFixturePriceBytes,
  turboFixturePriceToken,
  turboFixtureUploadInfo,
  turboFixtureUploadInfoProduction,
} from "./fixtures/turbo/index.ts";
import {
  HARNESS_GATEWAY_A,
  worldWithHarnessPassport,
  worldWithRecordedMainnetItem,
} from "./helpers/metadata-capture-world.ts";

const CTX: IssueContext = {
  runUrl: "https://github.com/example/repo/actions/runs/1",
  commit: "0123456789abcdef0123456789abcdef01234567",
  observedAt: "2026-12-13T09:00:00.000Z",
};

function jsonFetch(body: unknown): TurboFetch {
  return async () => ({
    status: 200,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  });
}

function assertRed(findings: readonly Finding[], needles: readonly string[]): string {
  assert.ok(findings.length > 0, "planted drift must produce a finding");
  const body = renderIssueBody(findings, CTX, PROVIDER_CANARY_ISSUE_COPY);
  for (const needle of needles) {
    assert.ok(body.includes(needle), `issue body must include ${needle}`);
  }
  assert.match(body, /Expected:/);
  assert.match(body, /Observed:/);
  return body;
}

const SANDBOX_PIN = turboFixtureInfo.addresses.ethereum!;

const PERMANENT_ROW = STORAGE_SERVICES["turbo-ardrive"];

const SANDBOX_NS = 84532;

function sandboxPending(
  becameCurrentAtSec: number | null,
): PendingUri {
  return {
    kind: "passport",
    namespace: SANDBOX_NS,
    uri: "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    becameCurrentAtSec,
  };
}

describe("provider canary verdicts — recorded responses are green", () => {
  it("deposit target equals the pin; checksum case does not matter", async () => {
    const info = await turboGetInfo({
      paymentBase: "https://payment.test/v1",
      fetchImpl: jsonFetch(turboFixtureInfo),
    });
    assert.deepEqual(
      verdictTurboDeposit({ service: "svc", token: "ethereum", pinned: SANDBOX_PIN, info }),
      [],
    );
    assert.deepEqual(
      verdictTurboDeposit({
        service: "svc",
        token: "ethereum",
        pinned: SANDBOX_PIN.toLowerCase(),
        info,
      }),
      [],
    );
  });

  it("free limit covers the maximum signed photo; prices answer", async () => {
    const bound = await maxSignedPassportPhotoBytes();
    const production = await turboGetUploadInfo({
      uploadBase: "https://upload.test/v1",
      fetchImpl: jsonFetch(turboFixtureUploadInfoProduction),
    });
    assert.deepEqual(
      verdictTurboUploadLimit({ service: "svc", info: production, photoBoundBytes: bound }),
      [],
    );
    const bytes = await turboGetPriceBytes({
      paymentBase: "https://payment.test/v1",
      bytes: bound,
      fetchImpl: jsonFetch(turboFixturePriceBytes),
    });
    const token = await turboGetPriceToken({
      paymentBase: "https://payment.test/v1",
      token: "base-eth",
      amountBaseUnits: 10n ** 15n,
      fetchImpl: jsonFetch(turboFixturePriceToken),
    });
    assert.deepEqual(verdictTurboPrice({ service: "svc", query: "bytes", result: bytes }), []);
    assert.deepEqual(verdictTurboPrice({ service: "svc", query: "base-eth", result: token }), []);
  });

  it("a recorded mainnet document is fetched and proven", async () => {
    const gateway = "https://turbo-gateway.com";
    const id = RECORDED_IDS.type3Both;
    const world = worldWithRecordedMainnetItem({ gateway, id });
    const proven = await fetchProvenDocument(world, id, [gateway]);
    assert.deepEqual(
      verdictGateway({ gateway, attempts: [{ id, result: proven }] }),
      [],
    );
  });

  it("a fresh pass, the recorded chain id and a fresh feed are green", () => {
    const last = Date.parse(providerFixtureMetadataStatus.lastPassCompletedAt!);
    assert.deepEqual(
      verdictMetadataStatus({
        subject: "status",
        observation: {
          kind: "status",
          lastPassCompletedAt: providerFixtureMetadataStatus.lastPassCompletedAt,
          pendingUriCount: providerFixtureMetadataStatus.pendingUriCount,
          oldestRecoverablePendingAt: null,
          lostPastRetentionCount: 0,
          unagedPendingCount: 0,
        },
        nowMs: last + 60_000,
        staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
        recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
      }),
      [],
    );
    assert.deepEqual(
      verdictEvmRpc({
        url: "https://base-sepolia-rpc.publicnode.com",
        expectedChainId: SEPOLIA_CHAIN_ID,
        observation: {
          kind: "chain-id",
          chainId: Number(BigInt(providerFixtureEthChainId.result)),
        },
      }),
      [],
    );
    const f = providerFixtureChainlinkNative;
    assert.deepEqual(
      verdictChainlinkFeed({
        subject: f.namespace,
        feed: f.feed,
        toleranceSeconds: f.toleranceSeconds,
        nowSec: BigInt(f.blockTimestamp),
        observation: {
          kind: "round",
          answer: BigInt(f.answer),
          updatedAtSec: BigInt(f.updatedAt),
        },
      }),
      [],
    );
  });

  it("small adapters: photon, rates, http probe, wire", () => {
    assert.deepEqual(
      verdictPhoton({ query: "q", observation: { kind: "places", count: 2 } }),
      [],
    );
    assert.deepEqual(
      verdictCoinGecko({ rates: { ethUsd: 1n, eurUsd: 1n, btcUsd: 1n }, required: ["ethUsd", "eurUsd", "btcUsd"] }),
      [],
    );
    assert.deepEqual(
      verdictHttpProbe({
        canary: "chain-icons",
        check: "chain-icon",
        subject: "u",
        contentTypePrefix: "image/",
        observation: { kind: "response", status: 200, contentType: "image/png" },
      }),
      [],
    );
    assert.deepEqual(
      verdictLayerZeroWire({ observation: { kind: "ran", wireErrors: [], metadataError: null } }),
      [],
    );
    assert.deepEqual(
      verdictVincent({
        vin: "v",
        observation: { kind: "decoded", valid: true, attributeCount: 3, errors: [] },
      }),
      [],
    );
  });
});

describe("provider canary verdicts — planted drift is red with an issue body", () => {
  it("a changed deposit address", async () => {
    const drifted = {
      ...turboFixtureInfo,
      addresses: {
        ...turboFixtureInfo.addresses,
        ethereum: "0x00000000000000000000000000000000000000aa",
      },
    };
    const info = await turboGetInfo({
      paymentBase: "https://payment.test/v1",
      fetchImpl: jsonFetch(drifted),
    });
    const findings = verdictTurboDeposit({
      service: "turbo-ario-sandbox",
      token: "ethereum",
      pinned: SANDBOX_PIN,
      info,
    });
    const body = assertRed(findings, [
      "turbo-deposit",
      "turbo-ario-sandbox/ethereum",
      SANDBOX_PIN,
      "0x00000000000000000000000000000000000000aa",
    ]);
    assert.ok(body.includes(CTX.runUrl!));
    assert.ok(body.includes(CTX.commit!));
  });

  it("a token missing from the payment info is red", async () => {
    const { ethereum: _gone, ...rest } = turboFixtureInfo.addresses;
    const info = await turboGetInfo({
      paymentBase: "https://payment.test/v1",
      fetchImpl: jsonFetch({ ...turboFixtureInfo, addresses: rest }),
    });
    assert.equal(
      verdictTurboDeposit({ service: "s", token: "ethereum", pinned: SANDBOX_PIN, info }).length,
      1,
    );
  });

  it("a gateway document that fails its proof", async () => {
    const harness = readHarnessPassport("type3");
    const world = worldWithHarnessPassport({ brokenHeaderOnly: true });
    const proven = await fetchProvenDocument(world, harness.id, [HARNESS_GATEWAY_A]);
    assert.equal(proven.doc, null);
    const findings = verdictGateway({
      gateway: HARNESS_GATEWAY_A,
      attempts: [{ id: harness.id, result: proven }],
    });
    assertRed(findings, ["gateway-proof", HARNESS_GATEWAY_A, harness.id, "broken_header"]);
  });

  it("a gateway with no document to prove is red, never green over an empty set", () => {
    const findings = verdictGateway({ gateway: "https://ar-io.dev", attempts: [] });
    assertRed(findings, ["https://ar-io.dev", "no document"]);
  });

  it("a permanent row proves the pinned settled id", async () => {
    const gateway = "https://turbo-gateway.com";
    const base = worldWithRecordedMainnetItem({
      gateway,
      id: SETTLED_GATEWAY_CANARY_DOCUMENT_ID,
    });
    const out = await runReadGatewayCanary(PERMANENT_ROW, gateway, base);
    assert.deepEqual(out.findings, []);
  });

  it("a recoverable URI pending past the capture bound is red", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    const becameSec = Math.floor(
      (nowMs - METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS - 60_000) / 1000,
    );
    const health = summarizePendingCaptureHealth(
      [sandboxPending(becameSec)],
      nowMs,
    );
    assert.equal(health.lostPastRetentionCount, 0);
    assert.ok(health.oldestRecoverablePendingAt != null);
    const findings = verdictMetadataStatus({
      subject: "status",
      observation: {
        kind: "status",
        lastPassCompletedAt: new Date(nowMs - 60_000).toISOString(),
        pendingUriCount: health.pendingUriCount,
        oldestRecoverablePendingAt: health.oldestRecoverablePendingAt,
        lostPastRetentionCount: health.lostPastRetentionCount,
        unagedPendingCount: health.unagedPendingCount,
      },
      nowMs,
      staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
      recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
    });
    assertRed(findings, ["oldestRecoverablePendingAt", health.oldestRecoverablePendingAt!]);
  });

  it("an ephemeral URI past retention is lost, not red", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    const becameSec = Math.floor(
      (nowMs - STORAGE_EPHEMERAL_RETENTION_MS - 60_000) / 1000,
    );
    const health = summarizePendingCaptureHealth(
      [sandboxPending(becameSec)],
      nowMs,
    );
    assert.equal(health.lostPastRetentionCount, 1);
    assert.equal(health.oldestRecoverablePendingAt, null);
    assert.deepEqual(
      verdictMetadataStatus({
        subject: "status",
        observation: {
          kind: "status",
          lastPassCompletedAt: new Date(nowMs - 60_000).toISOString(),
          pendingUriCount: health.pendingUriCount,
          oldestRecoverablePendingAt: health.oldestRecoverablePendingAt,
          lostPastRetentionCount: health.lostPastRetentionCount,
          unagedPendingCount: health.unagedPendingCount,
        },
        nowMs,
        staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
        recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
      }),
      [],
    );
  });

  it("a verifier URI updated long after the join is not counted as lost", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    // URI-current time is the profile update (recent), not the stake join
    // (which would sit past ephemeral retention and count as lost).
    const updateSec = Math.floor((nowMs - 60_000) / 1000);
    const health = summarizePendingCaptureHealth(
      [
        {
          kind: "kar_pro",
          namespace: SANDBOX_NS,
          uri: "ar://BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
          becameCurrentAtSec: updateSec,
        },
      ],
      nowMs,
    );
    assert.equal(health.lostPastRetentionCount, 0);
    assert.equal(health.unagedPendingCount, 0);
    assert.ok(health.oldestRecoverablePendingAt != null);
  });

  it("a fresh recoverable pending URI is green", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    const becameSec = Math.floor((nowMs - 60_000) / 1000);
    const health = summarizePendingCaptureHealth(
      [sandboxPending(becameSec)],
      nowMs,
    );
    assert.equal(health.lostPastRetentionCount, 0);
    assert.ok(health.oldestRecoverablePendingAt != null);
    assert.deepEqual(
      verdictMetadataStatus({
        subject: "status",
        observation: {
          kind: "status",
          lastPassCompletedAt: new Date(nowMs - 60_000).toISOString(),
          pendingUriCount: health.pendingUriCount,
          oldestRecoverablePendingAt: health.oldestRecoverablePendingAt,
          lostPastRetentionCount: health.lostPastRetentionCount,
          unagedPendingCount: health.unagedPendingCount,
        },
        nowMs,
        staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
        recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
      }),
      [],
    );
  });

  it("the e2e-recorded status body has the five capture-health fields", () => {
    assert.equal(providerFixtureMetadataStatusLocal.pendingUriCount, 1);
    assert.equal(providerFixtureMetadataStatusLocal.lostPastRetentionCount, 0);
    assert.equal(providerFixtureMetadataStatusLocal.unagedPendingCount, 1);
    assert.equal(
      providerFixtureMetadataStatusLocal.lastPassCompletedAt,
      null,
    );
    assert.equal(providerFixtureMetadataStatusLocal.oldestRecoverablePendingAt, null);
  });

  it("the recorded production status body is a protocol finding (fields missing)", async () => {
    const out = await runMetadataStatusCanary({
      fetch: async () =>
        new Response(JSON.stringify(providerFixtureMetadataStatus), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.equal(out.length, 1);
    assertRed(out[0]!.findings, ["protocol", "missing or mistyped"]);
  });

  it("a null or stale lastPassCompletedAt", () => {
    const last = Date.parse(providerFixtureMetadataStatus.lastPassCompletedAt!);
    const nullFindings = verdictMetadataStatus({
      subject: "status",
      observation: {
        kind: "status",
        lastPassCompletedAt: null,
        pendingUriCount: 2,
        oldestRecoverablePendingAt: null,
        lostPastRetentionCount: 0,
        unagedPendingCount: 0,
      },
      nowMs: last,
      staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
      recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
    });
    assertRed(nullFindings, ["metadata-status", "lastPassCompletedAt = null"]);

    const stale = verdictMetadataStatus({
      subject: "status",
      observation: {
        kind: "status",
        lastPassCompletedAt: providerFixtureMetadataStatus.lastPassCompletedAt,
        pendingUriCount: providerFixtureMetadataStatus.pendingUriCount,
        oldestRecoverablePendingAt: null,
        lostPastRetentionCount: 0,
        unagedPendingCount: 0,
      },
      nowMs: last + METADATA_CAPTURE_STALE_AFTER_MS + 60_000,
      staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
      recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
    });
    assertRed(stale, [providerFixtureMetadataStatus.lastPassCompletedAt!]);

    const down = verdictMetadataStatus({
      subject: "status",
      observation: { kind: "unavailable", detail: "HTTP 503" },
      nowMs: last,
      staleAfterMs: METADATA_CAPTURE_STALE_AFTER_MS,
      recoverablePendingBoundMs: METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
    });
    assertRed(down, ["HTTP 503"]);
  });

  it("an RPC chain id mismatch", () => {
    const findings = verdictEvmRpc({
      url: "https://base-sepolia-rpc.publicnode.com",
      expectedChainId: ETHEREUM_SEPOLIA_CHAIN_ID,
      observation: {
        kind: "chain-id",
        chainId: Number(BigInt(providerFixtureEthChainId.result)),
      },
    });
    assertRed(findings, [
      "evm-rpc-chain-id",
      `eth_chainId = ${ETHEREUM_SEPOLIA_CHAIN_ID}`,
      `eth_chainId = ${SEPOLIA_CHAIN_ID}`,
    ]);
  });

  it("a free limit below the photo bound", async () => {
    const bound = await maxSignedPassportPhotoBytes();
    const info = await turboGetUploadInfo({
      uploadBase: "https://upload.test/v1",
      fetchImpl: jsonFetch({
        ...turboFixtureUploadInfo,
        freeUploadLimitBytes: bound - 1,
      }),
    });
    const findings = verdictTurboUploadLimit({
      service: "turbo-ario-sandbox",
      info,
      photoBoundBytes: bound,
    });
    assertRed(findings, [
      "turbo-upload",
      `freeUploadLimitBytes >= ${bound}`,
      `freeUploadLimitBytes = ${bound - 1}`,
    ]);
  });

  it("the recorded production limit still covers the bound; the bound is not a copy", async () => {
    const bound = await maxSignedPassportPhotoBytes();
    assert.ok(bound > 100 * 1024, "bound includes the signed header and tags");
    assert.ok(bound <= turboFixtureUploadInfoProduction.freeUploadLimitBytes);
  });

  it("a stale feed and an unreadable round", () => {
    const f = providerFixtureChainlinkNative;
    const stale = verdictChainlinkFeed({
      subject: "84532/native",
      feed: f.feed,
      toleranceSeconds: f.toleranceSeconds,
      nowSec: BigInt(f.updatedAt) + BigInt(f.toleranceSeconds) + 1n,
      observation: { kind: "round", answer: BigInt(f.answer), updatedAtSec: BigInt(f.updatedAt) },
    });
    assertRed(stale, ["chainlink-feed", f.feed, "age"]);
    assert.equal(
      verdictChainlinkFeed({
        subject: "s",
        feed: f.feed,
        toleranceSeconds: f.toleranceSeconds,
        nowSec: BigInt(f.blockTimestamp),
        observation: { kind: "round", answer: 0n, updatedAtSec: BigInt(f.updatedAt) },
      }).length,
      1,
    );
  });

  it("a VIN the dataset cannot decode, a failing wire check and empty probe sets", () => {
    assertRed(
      verdictVincent({
        vin: "1HGBH41JXMN109186",
        observation: {
          kind: "decoded",
          valid: true,
          attributeCount: 0,
          errors: [{ code: "unknown-wmi", message: "missing leaf" }],
        },
      }),
      ["vincent-decode", "unknown-wmi"],
    );
    assertRed(
      verdictLayerZeroWire({
        observation: { kind: "ran", wireErrors: ["peer mismatch"], metadataError: "HTTP 500" },
      }),
      ["peer mismatch", "HTTP 500"],
    );
    assert.equal(verdictNonEmpty("evm-rpc", "c", "RPC URLs", 0).length, 1);
    assert.equal(verdictNonEmpty("evm-rpc", "c", "RPC URLs", 1).length, 0);
  });

  it("an RPC URL outside the registry, and a registered RPC nobody probes", () => {
    const outside = verdictEvmRpcRegistry({
      targetUrls: ["https://rpc.example.invalid"],
      entries: PROVIDERS,
      match: matchProviderBase,
    });
    assert.ok(outside.some((f) => f.observed === "no registry entry"));
    assert.ok(outside.some((f) => f.observed === "no probe target"));
  });
});

describe("provider canary issue lifecycle", () => {
  const finding: Finding = {
    canary: "evm-rpc",
    check: "evm-rpc-chain-id",
    subject: "https://rpc.test",
    expected: "eth_chainId = 84532",
    observed: "eth_chainId = 1",
  };

  it("creates one issue, edits only when findings change, closes on green", () => {
    const created = planIssueAction({
      findings: [finding],
      ctx: CTX,
      open: null,
      copy: PROVIDER_CANARY_ISSUE_COPY,
    });
    assert.equal(created.kind, "create");
    if (created.kind !== "create") return;
    assert.equal(created.title, CANARY_ISSUE_TITLE);

    const later: IssueContext = { ...CTX, runUrl: "https://example.test/run/2", observedAt: "2026-12-14T09:00:00.000Z" };
    const same = planIssueAction({
      findings: [finding],
      ctx: later,
      open: { number: 7, body: created.body },
      copy: PROVIDER_CANARY_ISSUE_COPY,
    });
    assert.deepEqual(same, { kind: "none" });

    const changed = planIssueAction({
      findings: [finding, { ...finding, subject: "https://rpc2.test" }],
      ctx: later,
      open: { number: 7, body: created.body },
      copy: PROVIDER_CANARY_ISSUE_COPY,
    });
    assert.equal(changed.kind, "edit");

    const closed = planIssueAction({
      findings: [],
      ctx: later,
      open: { number: 7, body: created.body },
      copy: PROVIDER_CANARY_ISSUE_COPY,
    });
    assert.equal(closed.kind, "close");
    if (closed.kind === "close") assert.ok(closed.comment.includes(later.runUrl!));

    assert.deepEqual(
      planIssueAction({
        findings: [],
        ctx: later,
        open: null,
        copy: PROVIDER_CANARY_ISSUE_COPY,
      }),
      { kind: "none" },
    );
  });

  it("the fingerprint ignores order and run context, not values", () => {
    const other = { ...finding, subject: "b" };
    assert.equal(
      findingsFingerprint([finding, other]),
      findingsFingerprint([other, finding]),
    );
    assert.notEqual(
      findingsFingerprint([finding]),
      findingsFingerprint([{ ...finding, observed: "eth_chainId = 2" }]),
    );
  });

  it("the rendered body is public text: no addresses of servers, no secrets", () => {
    const body = renderIssueBody([finding], CTX, PROVIDER_CANARY_ISSUE_COPY);
    assert.equal(/\b\d{1,3}(\.\d{1,3}){3}\b/.test(body), false);
    assert.equal(/\.env|private key|secret/i.test(body), false);
  });

  it("indexer liveness uses a distinct maintainer issue title", () => {
    const finding: Finding = {
      canary: "indexer-liveness",
      check: "indexer-ready",
      subject: "GET /ready",
      expected: "GET /ready answers HTTP 200",
      observed: "HTTP 502",
    };
    const created = planIssueAction({
      findings: [finding],
      ctx: CTX,
      open: null,
      copy: INDEXER_LIVENESS_ISSUE_COPY,
    });
    assert.equal(created.kind, "create");
    if (created.kind === "create") {
      assert.equal(created.title, LIVENESS_ISSUE_TITLE);
      assert.notEqual(created.title, CANARY_ISSUE_TITLE);
    }
  });
});

describe("indexer liveness verdicts", () => {
  const requiredChainIds = commercialEip155Ids().map((id) => Number(id));
  assert.ok(requiredChainIds.length > 0, "commercial EVM chains must exist");

  /** Commercial `/status` rows built from the registry — not a production file. */
  function commercialStatusChains(blockTimestampSec: number): IndexerStatusChain[] {
    return commercialEip155Ids().map((chainId) => ({
      name: `ns-${Number(chainId)}`,
      id: Number(chainId),
      blockTimestampSec,
    }));
  }

  const tipTs = Math.floor(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000);
  const nowFresh = tipTs * 1000 + 60_000;
  const freshChains = commercialStatusChains(tipTs);

  it("fresh commercial chains with ready 200 are green", () => {
    assert.equal(providerFixturePonderReady200, "");
    for (const chainId of commercialEip155Ids()) {
      assert.ok(requireEvmCommercialActive(chainId).indexFromBlock > 0);
    }
    assert.deepEqual(
      verdictIndexerLiveness({
        ready: { kind: "ready", status: 200 },
        status: { kind: "status", chains: freshChains },
        requiredChainIds,
        nowMs: nowFresh,
        freshnessMs: INDEXER_STATUS_FRESHNESS_MS,
      }),
      [],
    );
  });

  it("red when /ready answers non-200, does not answer, a chain is missing, or a timestamp is stale", () => {
    assert.equal(
      providerFixturePonderReady503,
      "Historical indexing is not complete.",
    );
    assertRed(
      verdictIndexerLiveness({
        ready: { kind: "ready", status: 503 },
        status: { kind: "status", chains: freshChains },
        requiredChainIds,
        nowMs: nowFresh,
        freshnessMs: INDEXER_STATUS_FRESHNESS_MS,
      }),
      ["indexer-ready", "HTTP 503"],
    );

    assertRed(
      verdictIndexerLiveness({
        ready: { kind: "unavailable", detail: "fetch failed" },
        status: { kind: "status", chains: freshChains },
        requiredChainIds,
        nowMs: nowFresh,
        freshnessMs: INDEXER_STATUS_FRESHNESS_MS,
      }),
      ["unavailable: fetch failed"],
    );

    assertRed(
      verdictIndexerLiveness({
        ready: { kind: "ready", status: 200 },
        status: {
          kind: "status",
          chains: freshChains.filter((c) => c.id !== 84532),
        },
        requiredChainIds,
        nowMs: nowFresh,
        freshnessMs: INDEXER_STATUS_FRESHNESS_MS,
      }),
      ["chain missing from /status", "84532"],
    );

    assertRed(
      verdictIndexerLiveness({
        ready: { kind: "ready", status: 200 },
        status: { kind: "status", chains: freshChains },
        requiredChainIds,
        nowMs: tipTs * 1000 + INDEXER_STATUS_FRESHNESS_MS + 60_000,
        freshnessMs: INDEXER_STATUS_FRESHNESS_MS,
      }),
      ["block.timestamp", "min ago"],
    );
  });

  it("live runner is green on recorded ready body and registry-built status", async () => {
    const statusBody: Record<
      string,
      { id: number; block: { number: number; timestamp: number } }
    > = {};
    for (const chainId of commercialEip155Ids()) {
      const stack = requireEvmCommercialActive(chainId);
      statusBody[`ns-${Number(chainId)}`] = {
        id: Number(chainId),
        block: {
          number: stack.indexFromBlock,
          timestamp: tipTs,
        },
      };
    }
    // Recorded local /status shape is exercised for parse-only (localhost).
    assert.equal(providerFixturePonderStatusLocal.localhost?.id, 31337);

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/ready")) {
        return new Response(providerFixturePonderReady200, { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify(statusBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const results = await runIndexerLivenessCanary({
      fetch: fetchImpl,
      nowMs: () => nowFresh,
    });
    assert.equal(results.length, 1);
    assert.deepEqual(results[0]!.findings, []);
  });

  it("planted: runner with recorded ready and a stale timestamp is red", async () => {
    const statusBody: Record<
      string,
      { id: number; block: { number: number; timestamp: number } }
    > = {};
    for (const chainId of commercialEip155Ids()) {
      const stack = requireEvmCommercialActive(chainId);
      statusBody[`ns-${Number(chainId)}`] = {
        id: Number(chainId),
        block: {
          number: stack.indexFromBlock,
          timestamp: tipTs,
        },
      };
    }
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/ready")) {
        return new Response(providerFixturePonderReady200, { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify(statusBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const results = await runIndexerLivenessCanary({
      fetch: fetchImpl,
      nowMs: () => tipTs * 1000 + INDEXER_STATUS_FRESHNESS_MS + 60_000,
    });
    assert.ok(results[0]!.findings.length > 0, "stale timestamp must be red");
    assert.ok(
      results[0]!.findings.some((f) => f.observed.includes("min ago")),
      results[0]!.findings.map((f) => f.observed).join("; "),
    );
  });
});

describe("chain block-time canary", () => {
  it("rate_limited is a finding that no measurement was taken", async () => {
    const out = await runChainBlockTimeCanary({
      fetch: async () => new Response("rate limited", { status: 429 }),
    });
    assert.equal(out.length, commercialEip155Ids().length);
    for (const row of out) {
      assert.equal(row.check, "block-time");
      assertRed(row.findings, [
        row.subject,
        "no measurement was taken",
      ]);
      assert.ok(
        row.findings.some((finding) =>
          finding.observed.includes(`chain ${row.subject} rate_limited`),
        ),
        row.findings.map((finding) => finding.observed).join("; "),
      );
    }
  });
});
