import { readFileSync } from "node:fs";

import { DEPLOYMENT_PATH } from "./load-deployment.js";

const deployment = JSON.parse(readFileSync(DEPLOYMENT_PATH(), "utf8")) as Record<string, string>;

const exports: string[] = [
  `export PONDER_KAR_PASSPORT_ADDRESS='${deployment.karPassport}'`,
  `export PONDER_KAR_PRO_PASS_ADDRESS='${deployment.karProPass}'`,
  `export PONDER_KAR_PRO_STAKING_ADDRESS='${deployment.karProStaking}'`,
  `export PONDER_USDC_ADDRESS='${deployment.usdc}'`,
  `export PONDER_NATIVE_FEED_ADDRESS='${deployment.nativeFeed}'`,
];

console.log(exports.join("\n"));
