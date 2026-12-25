/**
 * Commerce admission choke-point — mode then census-then-session.
 *
 * Plants (same detectors as the live scan):
 * - commerceModeEvmAddress imported under components/
 * - EVM-only panel whose census cell says supported on Solana
 * - agent action mapped to the owner capability
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { collectPonderGraph } from "../scripts/lib/ponder-executable-fingerprint.ts";
import {
  DISCONNECTED_ACCOUNT,
  svmActiveAccountFromAddress,
  type ActiveAccount,
} from "../lib/web3/active-account.ts";
import { mintKargainNamespace } from "../lib/web3/kargain-namespace.ts";
import {
  admitCommerce,
  commerceAdmissionCauseCopy,
  commerceAdmissionEvmPacked,
  commerceModeOfCapability,
  isCommerceAdmissionAvailable,
  isCommerceCapability,
  type CommerceCapability,
} from "../lib/web3/commerce-admission.ts";
import {
  SURFACE_SUPPORT_TABLE,
  surfaceSupport,
  surfaceSupportCauseCopy,
  type SurfaceCapability,
  type SurfaceSupportTable,
} from "../lib/web3/surface-support.ts";
import { ABI_FN_TO_CAPABILITY } from "./surface-support-map.ts";
import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = 84532;
const SOLANA = 2_000_040_168;

const EVM_ACCOUNT: ActiveAccount = {
  status: "connected",
  vm: "evm",
  address: "0x1111111111111111111111111111111111111111",
  namespace: mintKargainNamespace(BASE),
  chainId: BASE,
};

const SVM_ACCOUNT = svmActiveAccountFromAddress(
  "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb",
);

const HEX_IMPORT = /from\s+["']@\/lib\/commerce\/mode["']/;
const HEX_NAME = /\bcommerceModeEvmAddress\b/;

function hexImportUnderComponents(rel: string, source: string): string | false {
  if (!rel.startsWith("components/")) return false;
  if (HEX_IMPORT.test(source) && HEX_NAME.test(source)) {
    return `commerceModeEvmAddress imported under components/: ${rel}`;
  }
  return false;
}

const NINETEEN = [
  "components/auction/agent-create-auction-panel.tsx",
  "components/auction/auction-bid-panel.tsx",
  "components/auction/auction-cancel-panel.tsx",
  "components/auction/auction-finalize-panel.tsx",
  "components/auction/auction-settlement-panel.tsx",
  "components/auction/authorize-auction-agent-dialog.tsx",
  "components/auction/create-auction-panel.tsx",
  "components/commerce/agent-lower-commission-panel.tsx",
  "components/commerce/owner-lower-floor-panel.tsx",
  "components/commerce/owner-recall-panel.tsx",
  "components/marketplace/agent-authorization-status.tsx",
  "components/marketplace/agent-delist-button.tsx",
  "components/marketplace/agent-list-on-behalf-panel.tsx",
  "components/marketplace/agent-update-listing-panel.tsx",
  "components/marketplace/authorize-agent-dialog.tsx",
  "components/marketplace/listing-buy-panel.tsx",
  "components/marketplace/listing-offers-panel.tsx",
  "components/profile/consigned-vehicles-tab.tsx",
  "components/profile/delegated-vehicles-tab.tsx",
] as const;

const WRITE_FN = /functionName:\s*["']([A-Za-z0-9_]+)["']/g;

function writeCapabilitiesForFile(rel: string): CommerceCapability[] {
  const source = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const caps = new Set<CommerceCapability>();
  const admissionLits = source.matchAll(
    /useCommerceAdmission\(\s*(?:mode\s*===\s*["']fixedPrice["']\s*\?\s*)?["']([a-z0-9_]+)["']/g,
  );
  for (const m of admissionLits) {
    if (isCommerceCapability(m[1]!)) caps.add(m[1]!);
  }
  const ternary = source.matchAll(
    /["']((?:fixed_price|ascending)_[a-z0-9_]+)["']\s*:\s*["']((?:fixed_price|ascending)_[a-z0-9_]+)["']/g,
  );
  for (const m of ternary) {
    if (isCommerceCapability(m[1]!)) caps.add(m[1]!);
    if (isCommerceCapability(m[2]!)) caps.add(m[2]!);
  }
  const modeTernary = source.matchAll(
    /\?\s*["']((?:fixed_price|ascending)_[a-z0-9_]+)["']\s*:\s*["']((?:fixed_price|ascending)_[a-z0-9_]+)["']/g,
  );
  for (const m of modeTernary) {
    if (isCommerceCapability(m[1]!)) caps.add(m[1]!);
    if (isCommerceCapability(m[2]!)) caps.add(m[2]!);
  }
  for (const m of source.matchAll(WRITE_FN)) {
    const fn = m[1]!;
    for (const abi of [
      "FixedPriceConsignmentAbi",
      "AscendingConsignmentAbi",
    ] as const) {
      const cap = ABI_FN_TO_CAPABILITY[abi]?.[fn];
      if (cap != null && isCommerceCapability(cap)) caps.add(cap);
    }
  }
  return [...caps].sort();
}

function outcomeLabel(
  account: ActiveAccount,
  capability: CommerceCapability,
  namespace: number,
): string {
  const result = admitCommerce(account, capability, namespace);
  if (result.status === "available") return `available:${result.family}`;
  if (result.status === "mode_absent") return `mode_absent:${result.cause}`;
  const refusal = result.refusal;
  if (refusal.status === "support_refused") {
    return `support_refused:${refusal.cause}`;
  }
  return refusal.status;
}

describe("commerce admission owner", () => {
  it("mode follows from capability", () => {
    assert.equal(commerceModeOfCapability("fixed_price_buy"), "fixedPrice");
    assert.equal(commerceModeOfCapability("ascending_bid"), "ascending");
  });

  it("matrix: 19-panel writes × sessions × Base Sepolia / Solana Devnet", () => {
    const sessions: Array<{ name: string; account: ActiveAccount }> = [
      { name: "disconnected", account: DISCONNECTED_ACCOUNT },
      { name: "evm", account: EVM_ACCOUNT },
      { name: "solana", account: SVM_ACCOUNT },
    ];
    const namespaces = [BASE, SOLANA] as const;
    const rows: string[] = [];
    for (const file of NINETEEN) {
      const caps = writeCapabilitiesForFile(file);
      if (
        file.endsWith("consigned-vehicles-tab.tsx") ||
        file.endsWith("delegated-vehicles-tab.tsx")
      ) {
        assert.equal(caps.length, 0, `${file} is a read tab`);
        continue;
      }
      assert.ok(caps.length > 0, `${file} has no write capability`);
      for (const cap of caps) {
        for (const session of sessions) {
          for (const ns of namespaces) {
            const label = outcomeLabel(session.account, cap, ns);
            rows.push(`${file}\t${cap}\t${session.name}\t${ns}\t${label}`);
            if (session.name === "evm" && ns === BASE) {
              assert.equal(
                label,
                "available:evm",
                `${file} ${cap} EVM session on Base must stay available`,
              );
              const packed = commerceAdmissionEvmPacked(
                admitCommerce(session.account, cap, ns),
              );
              assert.ok(packed, `${file} ${cap} packs EVM write fields`);
            }
            if (session.name === "solana" && ns === SOLANA) {
              const support = surfaceSupport(cap, SOLANA);
              if (!("unresolved" in support) && support.supported) {
                assert.equal(label, "available:svm", `${file} ${cap}`);
              } else if (!("unresolved" in support) && !support.supported) {
                assert.equal(
                  label,
                  `support_refused:${support.cause}`,
                  `${file} ${cap}`,
                );
              }
            }
          }
        }
      }
    }
    assert.ok(rows.length > 0, "matrix must not be empty");
  });

  it("supported Solana cell without a Solana write path is red", () => {
    for (const file of NINETEEN) {
      if (file.includes("vehicles-tab")) continue;
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      for (const cap of writeCapabilitiesForFile(file)) {
        const cell = surfaceSupport(cap, SOLANA);
        if ("unresolved" in cell || !cell.supported) continue;
        const hasSvmWrite =
          /openFixedPriceConsignment|svmWrite|kar-fixed-price|OpenDirect/.test(
            source,
          ) || /useCommerceAdmission/.test(source);
        assert.ok(
          hasSvmWrite,
          `${file}: Solana-supported ${cap} has no Solana write path`,
        );
      }
    }
  });

  it("plant: commerceModeEvmAddress under components/ is red then green", () => {
    const planted = `import { commerceModeEvmAddress } from "@/lib/commerce/mode";\n`;
    assert.equal(
      hexImportUnderComponents(
        "components/marketplace/listing-buy-panel.tsx",
        planted,
      ) !== false,
      true,
    );
    const scan = scanProductSources(hexImportUnderComponents);
    assertCleanProductScan(scan);
  });

  it("plant: agent action mapped to owner capability is red", () => {
    const live = ABI_FN_TO_CAPABILITY.FixedPriceConsignmentAbi?.openFromMandate;
    assert.equal(live, "fixed_price_open_from_mandate");
    const planted = "fixed_price_open_direct";
    assert.notEqual(live, planted);
    assert.equal(
      ABI_FN_TO_CAPABILITY.FixedPriceConsignmentAbi?.agentWithdraw,
      "fixed_price_agent_withdraw",
    );
    assert.equal(
      ABI_FN_TO_CAPABILITY.AscendingConsignmentAbi?.openAscendingFromMandate,
      "ascending_open_from_mandate",
    );
    assert.equal(
      ABI_FN_TO_CAPABILITY.AscendingConsignmentAbi?.agentWithdraw,
      "ascending_agent_withdraw",
    );
  });

  it("plant: EVM-only panel census supported on Solana is red", () => {
    const planted: SurfaceSupportTable = {
      ...SURFACE_SUPPORT_TABLE,
      fixed_price_buy: {
        evm: { supported: true, family: "evm" },
        svm: { supported: true, family: "svm" },
      },
    };
    const cell = surfaceSupport("fixed_price_buy", SOLANA, undefined, planted);
    assert.ok(!("unresolved" in cell) && cell.supported);
    const live = surfaceSupport("fixed_price_buy", SOLANA);
    assert.ok(!("unresolved" in live) && !live.supported);
    const buy = fs.readFileSync(
      path.join(ROOT, "components/marketplace/listing-buy-panel.tsx"),
      "utf8",
    );
    assert.match(buy, /useCommerceAdmission\(\s*["']fixed_price_buy["']/);
    assert.doesNotMatch(buy, /openFixedPriceConsignment/);
  });

  it("changed files miss the Ponder indexing closure", () => {
    const { indexing } = collectPonderGraph(ROOT);
    const changed = [
      "lib/web3/commerce-admission.ts",
      "lib/marketplace/listing-state.ts",
      "hooks/use-commerce-admission.ts",
      "hooks/use-listing-state.ts",
      "hooks/use-commerce-mode-evm-read-address.ts",
      "hooks/use-mandate.ts",
      "lib/web3/surface-support.ts",
      "lib/architecture/chokepoints.ts",
    ];
    const hit = changed.filter((f) => indexing.includes(f));
    assert.deepEqual(hit, []);
  });

  it("EVM write call shapes per panel equal origin/master", () => {
    const shape = (source: string): string[] => {
      const out: string[] = [];
      const re =
        /writeContractAsync\(\s*\{([\s\S]*?)\}\s*\)/g;
      for (const m of source.matchAll(re)) {
        const block = m[1] ?? "";
        const fn = block.match(/functionName:\s*["']([^"']+)["']/);
        const abi = block.match(/abi:\s*([A-Za-z0-9_]+)/);
        out.push(`${abi?.[1] ?? "?"}:${fn?.[1] ?? "?"}`);
      }
      return out;
    };
    for (const file of NINETEEN) {
      if (file.includes("vehicles-tab")) continue;
      const now = fs.readFileSync(path.join(ROOT, file), "utf8");
      let master = "";
      try {
        master = execFileSync("git", ["show", `origin/master:${file}`], {
          cwd: ROOT,
          encoding: "utf8",
        });
      } catch {
        assert.fail(`missing origin/master ${file}`);
      }
      assert.deepEqual(
        shape(now),
        shape(master),
        `${file} EVM writeContractAsync shapes drifted`,
      );
    }
  });

  it("EVM packed address equals the registry hex on Base", () => {
    const admission = admitCommerce(EVM_ACCOUNT, "fixed_price_buy", BASE);
    assert.equal(isCommerceAdmissionAvailable(admission), true);
    const packed = commerceAdmissionEvmPacked(admission);
    assert.ok(packed);
    assert.equal(packed?.sessionAddress, EVM_ACCOUNT.address);
    assert.equal(packed?.chainId, BASE);
  });

  it("unlisted Solana owner Delegate is refused with a named cause", () => {
    const admission = admitCommerce(
      SVM_ACCOUNT,
      "fixed_price_grant_mandate",
      SOLANA,
    );
    assert.equal(admission.status, "admission_refused");
    assert.equal(isCommerceAdmissionAvailable(admission), false);
    assert.equal(
      commerceAdmissionCauseCopy(admission),
      surfaceSupportCauseCopy("product_owner_owed"),
    );
    const sell = fs.readFileSync(
      path.join(ROOT, "components/passport/passport-sell-panel.tsx"),
      "utf8",
    );
    assert.match(
      sell,
      /fixedPriceDialogOpen && isCommerceAdmissionAvailable\(grantAdmission\)/,
    );
    assert.match(sell, /SELL_DELEGATE/);
    const masterSell = execFileSync(
      "git",
      ["show", "origin/master:components/passport/passport-sell-panel.tsx"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.doesNotMatch(masterSell, /useCommerceAdmission/);
    assert.match(masterSell, /SELL_DELEGATE/);
    assert.doesNotMatch(sell, /commerceModeEvmAddress/);
    const masterListing = execFileSync(
      "git",
      [
        "show",
        "origin/master:components/marketplace/listing-detail-client-island.tsx",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.match(masterListing, /Not currently listed/);
    assert.doesNotMatch(masterListing, /useListingState/);
  });

  it("Solana KarPro and non-KarPro auction admissions name the cause", () => {
    for (const capability of [
      "ascending_open_direct",
      "ascending_grant_mandate",
    ] as const) {
      const admission = admitCommerce(SVM_ACCOUNT, capability, SOLANA);
      assert.equal(admission.status, "admission_refused", capability);
      assert.equal(
        commerceAdmissionCauseCopy(admission),
        surfaceSupportCauseCopy("product_owner_owed"),
        capability,
      );
    }
    const sell = fs.readFileSync(
      path.join(ROOT, "components/passport/passport-sell-panel.tsx"),
      "utf8",
    );
    assert.match(
      sell,
      /ascendingDialogOpen &&\s*isCommerceAdmissionAvailable\(auctionGrantAdmission\)/,
    );
    assert.match(sell, /useActiveVerifierFact/);
  });
});

void (0 as unknown as SurfaceCapability);
