/**
 * Shared Turbo response fixtures — imported by turbo-http tests and simulated-turbo.
 *
 * Provenance (each file):
 * - info.json — captured GET https://payment.services.ar-io.dev/v1/info (2026-12-03)
 * - upload-info.json — captured GET https://upload.services.ar-io.dev/v1/info (2026-12-04); free-tier fields used by the product
 * - upload-info-production.json — captured GET https://upload.ardrive.io/v1/info (2026-12-05); production per-item free ceiling
 * - price-bytes.json — captured GET …/v1/price/bytes/1024 (2026-12-03)
 * - price-token-base-eth.json — captured GET …/v1/price/base-eth/1000000000000000 (2026-12-03)
 * - free.json — captured GET …/v1/account/free?address=0x000…001 (2026-12-03)
 * - balance-404.txt — captured GET …/v1/account/balance/base-eth?address=0x000…001 → 404 body (2026-12-03)
 * - tx-status-absent.txt — captured GET https://upload.services.ar-io.dev/v1/tx/…/status → 404 body (2026-12-03)
 * - balance.json — derived from SDK TurboBalanceResponse (`payment.js` getBalance / types.d.ts ~152–169); sandbox returns 404 for an empty address, so a 200 body is constructed with the SDK fields
 * - tx-status-finalized.json — derived from upload status shape used by the product (`FINALIZED`); sandbox absent path captured above
 * - submit-creditedTransaction.json — captured POST …/v1/account/balance/base-eth for live deposit 0xa810… (84532, 2026-12-04); sibling captures: submit-credited-ethereum.json, submit-credited-solana.json
 * - submit-pendingTransaction.json / submit-failedTransaction.json — same variant object shape as the credited capture (credit-owner `destinationAddress`); other top-level keys are ignored by the decoder; pending/failed bodies were not observed live
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(DIR, name), "utf8"));
}

function readText(name: string): string {
  return readFileSync(join(DIR, name), "utf8");
}

export const turboFixtureInfo = readJson("info.json") as {
  version: string;
  addresses: Record<string, string>;
};

export const turboFixtureUploadInfo = readJson("upload-info.json") as {
  version: string;
  freeUploadLimitBytes: number;
  freeTier: {
    lifetimeBytes: number;
    ipBytes: number;
    maxItemBytes: number;
  };
  gateway: string;
  gateways: string[];
  addresses: Record<string, string>;
};

/** Production upload `/info` (upload.ardrive.io) — per-item free ceiling for overhead proofs. */
export const turboFixtureUploadInfoProduction = readJson(
  "upload-info-production.json",
) as {
  version: string;
  freeUploadLimitBytes: number;
  freeTier: {
    lifetimeBytes: number;
    ipBytes: number;
    maxItemBytes: number;
  };
  gateway: string;
  gateways: string[];
  addresses: Record<string, string>;
};

export const turboFixturePriceBytes = readJson("price-bytes.json") as {
  winc: string;
  adjustments: unknown[];
};

export const turboFixturePriceToken = readJson(
  "price-token-base-eth.json",
) as {
  winc: string;
  fees: unknown[];
  actualPaymentAmount: string;
};

export const turboFixtureFree = readJson("free.json") as {
  bytesRemaining: number;
};

export const turboFixtureBalance = readJson("balance.json") as {
  winc: string;
  controlledWinc: string;
  effectiveBalance: string;
};

export const turboFixtureBalance404Text = readText("balance-404.txt").trim();

export const turboFixtureTxStatusFinalized = readJson(
  "tx-status-finalized.json",
) as { status: string };

export const turboFixtureTxStatusAbsentText = readText(
  "tx-status-absent.txt",
).trim();

/** Live 84532 / base-eth deposit submit body (canonical credited fixture). */
export const turboFixtureSubmitCredited = readJson(
  "submit-creditedTransaction.json",
) as Record<string, unknown>;

/** Live 11155111 / ethereum deposit submit body. */
export const turboFixtureSubmitCreditedEthereum = readJson(
  "submit-credited-ethereum.json",
) as Record<string, unknown>;

/** Live Solana Devnet deposit submit body. */
export const turboFixtureSubmitCreditedSolana = readJson(
  "submit-credited-solana.json",
) as Record<string, unknown>;

export const turboFixtureSubmitPending = readJson(
  "submit-pendingTransaction.json",
) as Record<string, unknown>;

export const turboFixtureSubmitFailed = readJson(
  "submit-failedTransaction.json",
) as Record<string, unknown>;

/**
 * Build a sandbox-shaped submit body for a concrete tx.
 * `destinationAddress` is the **payer** (Turbo credit owner), matching recorded bodies.
 */
export function turboSubmitBody(
  variant: "creditedTransaction" | "pendingTransaction" | "failedTransaction",
  args: {
    transactionId: string;
    destinationAddress: string;
    tokenType?: string;
    winstonCreditAmount?: string;
    message?: string;
  },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    [variant]: {
      transactionId: args.transactionId,
      destinationAddress: args.destinationAddress,
      winstonCreditAmount: args.winstonCreditAmount ?? "1000",
      tokenType: args.tokenType ?? "base-eth",
      blockHeight: 1,
    },
  };
  if (args.message != null) body.message = args.message;
  return body;
}
