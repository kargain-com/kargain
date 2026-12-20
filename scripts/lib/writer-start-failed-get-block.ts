/**
 * Writer-start gate measurement (#169): failed `eth_getBlockByNumber`
 * requests, counted from eRPC `erpc_network_failed_request_total`.
 *
 * That counter carries `category` and `error`. `erpc_upstream_request_total`
 * carries neither, so a filter on those labels never matches and prints 0
 * over an empty set.
 *
 * A scrape with no eRPC series is unmeasured, never a filled-in 0. A scrape
 * that answered and has no failed `eth_getBlockByNumber` series is 0: the
 * counter is absent until the first failure.
 */

import { commercialEip155Ids } from "../../lib/web3/commercial-active.ts";

export const ERPC_NETWORK_FAILED_REQUEST_METRIC =
  "erpc_network_failed_request_total" as const;

export const WRITER_START_GET_BLOCK_CATEGORY = "eth_getBlockByNumber" as const;

export type FailedGetBlockNetworkCount = {
  network: string;
  count: number;
};

export type FailedGetBlockMeasurement =
  | { kind: "unmeasured"; reason: string }
  | {
      kind: "counted";
      byNetwork: FailedGetBlockNetworkCount[];
      total: number;
    };

function parseLabels(raw: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const match of raw.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)) {
    labels[match[1]!] = match[2]!;
  }
  return labels;
}

function scrapeHasErpcSeries(metricsText: string): boolean {
  for (const line of metricsText.split(/\n/)) {
    if (line.startsWith("erpc_") || line.startsWith("# HELP erpc_") || line.startsWith("# TYPE erpc_")) {
      return true;
    }
  }
  return false;
}

export function commercialErpcNetworkLabel(chainId: number): string {
  return `evm:${chainId}`;
}

/**
 * Count failed `eth_getBlockByNumber` requests per commercial network.
 * Absence of a successful scrape is named; a successful scrape with no
 * failed series is zero.
 */
export function measureFailedGetBlockByNumber(
  metricsText: string,
): FailedGetBlockMeasurement {
  if (metricsText.trim() === "") {
    return { kind: "unmeasured", reason: "empty_metrics_scrape" };
  }
  if (!scrapeHasErpcSeries(metricsText)) {
    return { kind: "unmeasured", reason: "no_erpc_series" };
  }

  const counts = new Map<string, number>();
  for (const chainId of commercialEip155Ids()) {
    counts.set(commercialErpcNetworkLabel(chainId), 0);
  }

  const lineRe =
    /^(erpc_network_failed_request_total)\{([^}]*)\}\s+([0-9.eE+-]+)\s*$/;
  for (const line of metricsText.split(/\n/)) {
    const match = lineRe.exec(line);
    if (match == null) continue;
    const labels = parseLabels(match[2]!);
    if (labels.category !== WRITER_START_GET_BLOCK_CATEGORY) continue;
    const network = labels.network;
    if (network == null || network === "") {
      return { kind: "unmeasured", reason: "failed_series_missing_network" };
    }
    const value = Number(match[3]);
    if (!Number.isFinite(value)) {
      return { kind: "unmeasured", reason: "failed_series_non_numeric" };
    }
    counts.set(network, (counts.get(network) ?? 0) + value);
  }

  const byNetwork = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([network, count]) => ({ network, count }));
  const total = byNetwork.reduce((sum, row) => sum + row.count, 0);
  return { kind: "counted", byNetwork, total };
}

export function formatFailedGetBlockMeasurement(
  measurement: FailedGetBlockMeasurement,
): string {
  if (measurement.kind === "unmeasured") {
    return `writer_start failed_eth_getBlockByNumber=unmeasured reason=${measurement.reason}\n`;
  }
  const lines = measurement.byNetwork.map(
    (row) =>
      `writer_start failed_eth_getBlockByNumber network=${row.network} count=${row.count}`,
  );
  lines.push(
    `writer_start failed_eth_getBlockByNumber total=${measurement.total}`,
  );
  return `${lines.join("\n")}\n`;
}

function isExecutedAsCli(): boolean {
  const entry = process.argv[1];
  if (entry == null) return false;
  return /writer-start-failed-get-block\.(ts|js|mjs|cjs)$/.test(entry);
}

if (isExecutedAsCli()) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const measurement = measureFailedGetBlockByNumber(
    Buffer.concat(chunks).toString("utf8"),
  );
  process.stdout.write(formatFailedGetBlockMeasurement(measurement));
  if (measurement.kind === "unmeasured") process.exit(2);
  process.exit(measurement.total === 0 ? 0 : 1);
}
