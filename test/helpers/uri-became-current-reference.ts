/**
 * Reference URI-became-current port (test code only). Passes every ADR 0021
 * owner check. Independent of product builders so a product defect cannot
 * green the stand.
 */

import {
  oracleApplyPassport,
  oracleApplyVerifier,
} from "./uri-became-current-oracle.ts";
import type { UriBecameCurrentPort } from "./uri-became-current-port.ts";

export const referenceUriBecameCurrent: UriBecameCurrentPort = {
  applyVerifier: oracleApplyVerifier,
  applyPassport: oracleApplyPassport,
};
