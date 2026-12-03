/**
 * Shared Turbo response fixtures — sandbox captures + SDK submit shapes.
 * Imported by turbo-http tests and the simulated Turbo world.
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

export const turboFixtureSubmitCredited = readJson(
  "submit-creditedTransaction.json",
) as Record<string, unknown>;

export const turboFixtureSubmitPending = readJson(
  "submit-pendingTransaction.json",
) as Record<string, unknown>;

export const turboFixtureSubmitFailed = readJson(
  "submit-failedTransaction.json",
) as Record<string, unknown>;

/** Build an SDK-shaped submit body for a concrete tx / destination. */
export function turboSubmitBody(
  variant: "creditedTransaction" | "pendingTransaction" | "failedTransaction",
  args: {
    transactionId: string;
    destinationAddress: string;
    tokenType?: string;
    winstonCreditAmount?: string;
  },
): Record<string, unknown> {
  return {
    [variant]: {
      transactionId: args.transactionId,
      destinationAddress: args.destinationAddress,
      winstonCreditAmount: args.winstonCreditAmount ?? "1000",
      tokenType: args.tokenType ?? "base-eth",
      blockHeight: 1,
    },
  };
}
