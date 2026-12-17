/**
 * Renders evidence eRPC YAML from the writer-transport owner + profile.
 * Writer-facing getLogsMaxAllowedRange comes only from erpc-writer-transport.
 */
import { writeFileSync } from "node:fs";

import { commercialErpcGetLogsMaxAllowedRange } from "../../lib/architecture/erpc-writer-transport.ts";

const CHAIN = 84532;
const RANGE = commercialErpcGetLogsMaxAllowedRange(CHAIN);

type Profile =
  | "design"
  | "plant-low-floor"
  | "plant-empty-logs"
  | "plant-cache-disabled"
  | "budget-exhaust";

const profile = (process.argv[2] ?? "design") as Profile;
const outPath = process.argv[3];
if (!outPath) {
  throw new Error("usage: render-config.ts <profile> <out.yaml>");
}

const memoryCache = `database:
  evmJsonRpcCache:
    connectors:
      - id: memory
        driver: memory
        memory:
          maxItems: 10000
          maxTotalSize: "64MB"
    policies:
      # Start-block / finalized block reads while eRPC stays up (writer restart loops).
      - connector: memory
        network: "*"
        method: "eth_getBlockByNumber|eth_getBlockByHash"
        finality: finalized
        ttl: 24h
`;

const noCache = `# planted: cache disabled
`;

const historyBudgetProd = `    - id: history-budget
      rules:
        - method: "*"
          maxCount: 240
          period: 1h
`;

const historyBudgetExhaust = `    - id: history-budget
      rules:
        - method: "*"
          maxCount: 2
          period: 1m
`;

const headBudget = `    - id: head-budget
      rules:
        - method: "*"
          maxCount: 5000
          period: 1s
`;

function networkAndUpstreams(opts: {
  headFloor: number;
  includeHeadRefuse: boolean;
  includeHeadEmpty: boolean;
  historyOnly: boolean;
}): string {
  const ups: string[] = [];
  ups.push(`      - id: history
        endpoint: http://mock-history:18545
        rateLimitBudget: history-budget
        routing:
          scoreMultipliers:
            - network: "*"
              method: "*"
              overall: ${opts.historyOnly ? 2 : 0.2}
        evm:
          chainId: ${CHAIN}
          getLogsAutoSplittingRangeThreshold: 10000
          blockAvailability:
            lower:
              exactBlock: 0`);
  if (opts.includeHeadRefuse) {
    ups.push(`      - id: head_refuse
        endpoint: http://mock-head-refuse:18546
        rateLimitBudget: head-budget
        routing:
          scoreMultipliers:
            - network: "*"
              method: "*"
              overall: 2
        evm:
          chainId: ${CHAIN}
          getLogsAutoSplittingRangeThreshold: 1000
          blockAvailability:
            lower:
              exactBlock: ${opts.headFloor}`);
  }
  if (opts.includeHeadEmpty) {
    ups.push(`      - id: head_empty
        endpoint: http://mock-head-empty:18549
        rateLimitBudget: head-budget
        routing:
          scoreMultipliers:
            - network: "*"
              method: "*"
              overall: 5
        evm:
          chainId: ${CHAIN}
          getLogsAutoSplittingRangeThreshold: 1000
          blockAvailability:
            lower:
              exactBlock: 0`);
  }
  return `projects:
  - id: main
    networks:
      - architecture: evm
        evm:
          chainId: ${CHAIN}
          getLogsMaxAllowedRange: ${RANGE}
          getLogsSplitOnError: true
          getLogsSplitConcurrency: 4
    upstreams:
${ups.join("\n")}
`;
}

let body = "";
switch (profile) {
  case "design":
    body =
      `# ADR 0022 evidence — design (memory cache, history budget 240/1h).\n` +
      `logLevel: warn\nserver:\n  httpHostV4: 0.0.0.0\n  httpPortV4: 4000\n  maxTimeout: 30s\nmetrics:\n  enabled: false\n` +
      memoryCache +
      `rateLimiters:\n  budgets:\n` +
      historyBudgetProd +
      headBudget +
      networkAndUpstreams({
        headFloor: 59_000_000,
        includeHeadRefuse: true,
        includeHeadEmpty: false,
        historyOnly: false,
      });
    break;
  case "plant-low-floor":
    body =
      `# P1: head_refuse floor below true floor.\n` +
      `logLevel: warn\nserver:\n  httpHostV4: 0.0.0.0\n  httpPortV4: 4000\n  maxTimeout: 30s\nmetrics:\n  enabled: false\n` +
      memoryCache +
      `rateLimiters:\n  budgets:\n` +
      historyBudgetProd +
      headBudget +
      networkAndUpstreams({
        headFloor: 0,
        includeHeadRefuse: true,
        includeHeadEmpty: false,
        historyOnly: false,
      });
    break;
  case "plant-empty-logs":
    body =
      `# P2: admit empty eth_getLogs upstream.\n` +
      `logLevel: warn\nserver:\n  httpHostV4: 0.0.0.0\n  httpPortV4: 4000\n  maxTimeout: 30s\nmetrics:\n  enabled: false\n` +
      memoryCache +
      `rateLimiters:\n  budgets:\n` +
      historyBudgetProd +
      headBudget +
      networkAndUpstreams({
        headFloor: 0,
        includeHeadRefuse: false,
        includeHeadEmpty: true,
        historyOnly: false,
      });
    break;
  case "plant-cache-disabled":
    body =
      `# P3: cache disabled — start after history stop must fail.\n` +
      `logLevel: warn\nserver:\n  httpHostV4: 0.0.0.0\n  httpPortV4: 4000\n  maxTimeout: 30s\nmetrics:\n  enabled: false\n` +
      noCache +
      `rateLimiters:\n  budgets:\n` +
      historyBudgetProd +
      headBudget +
      networkAndUpstreams({
        headFloor: 59_000_000,
        includeHeadRefuse: true,
        includeHeadEmpty: false,
        historyOnly: false,
      });
    break;
  case "budget-exhaust":
    body =
      `# Design: history budget exhausted refuses (tight harness period).\n` +
      `logLevel: warn\nserver:\n  httpHostV4: 0.0.0.0\n  httpPortV4: 4000\n  maxTimeout: 30s\nmetrics:\n  enabled: false\n` +
      noCache +
      `rateLimiters:\n  budgets:\n` +
      historyBudgetExhaust +
      headBudget +
      networkAndUpstreams({
        headFloor: 59_000_000,
        includeHeadRefuse: false,
        includeHeadEmpty: false,
        historyOnly: true,
      });
    break;
  default:
    throw new Error(`unknown profile ${profile}`);
}

writeFileSync(outPath, body, "utf8");
process.stdout.write(`rendered ${profile} → ${outPath} getLogsMaxAllowedRange=${RANGE}\n`);
