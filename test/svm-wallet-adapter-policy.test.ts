/**
 * S8-2 — Solana kit / Wallet Standard / @solana/react only in SVM account owners.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";

const SVM_OWNERS = [
  "lib/web3/svm-account-adapter.ts",
  "lib/web3/svm-account-session.tsx",
  "lib/web3/svm-session-connect.ts",
  "lib/web3/svm-session-preference.ts",
  "lib/web3/svm-wallet-discovery.ts",
  "lib/web3/active-account.ts",
  "lib/web3/active-account-provider.tsx",
  // П-8: entry re-exports UseActiveAccountResult with svmWallet; Turbo door types Wallet.
  "hooks/use-active-account.ts",
  "lib/passport/upload-passport-metadata.ts",
  // Unit B Turbo deposit ports — Wallet type for SVM sign-and-send inject.
  "lib/storage/storage-deposit.ts",
  "lib/storage/storage-upload.ts",
  "hooks/use-storage-deposit-ports.ts",
  // §7.2 U4: sole PDA derivation owner — async getProgramDerivedAddress from kit.
  "lib/svm/derive-pda.ts",
  // §7.2 U5: write adapter (kit assemble) + sign-and-send port (Wallet Standard).
  "lib/web3/svm-write-adapter.ts",
  "lib/web3/svm-sign-and-send-port.ts",
  // S8-D1 9.3c: May simulate assembles unsigned kit wire (no wallet sign).
  "lib/passport/simulate-passport-may.ts",
] as const;

const SVM_DEP_IMPORT =
  /from\s*["']@(?:solana\/(?:kit|react)|wallet-standard\/[^"']+)["']/;

function svmDepPredicate(rel: string, source: string): string | false {
  if (!SVM_DEP_IMPORT.test(source)) return false;
  return `Solana wallet dep outside SVM adapter (${rel})`;
}

describe("svm wallet adapter policy (S8-2)", () => {
  it("kit / wallet-standard / solana react stay in SVM owners", () => {
    const scan = scanProductSources(svmDepPredicate, {
      owners: [...SVM_OWNERS],
    });
    assertCleanProductScan(scan, { owners: [...SVM_OWNERS] });
  });

  it("constructed dirty component import is red", () => {
    const dirty = `import { address } from "@solana/kit";\n`;
    assert.equal(
      svmDepPredicate("components/invented-svm.tsx", dirty),
      "Solana wallet dep outside SVM adapter (components/invented-svm.tsx)",
    );
  });

  it("svm-rpc stays green by avoiding wallet deps, and the parked placement stays red for the original reason", () => {
    const source = readFileSync("lib/web3/svm-rpc.ts", "utf8");
    assert.doesNotMatch(source, SVM_DEP_IMPORT);

    const parked = `import { createSolanaRpc } from "@solana/kit";\n`;
    assert.equal(
      svmDepPredicate("lib/web3/svm-rpc.ts", parked),
      "Solana wallet dep outside SVM adapter (lib/web3/svm-rpc.ts)",
    );
  });
});
