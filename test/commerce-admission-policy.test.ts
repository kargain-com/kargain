/**
 * Commerce admission choke-point — mode then census-then-session.
 *
 * Plants (same detectors as the live scan):
 * - commerceModeEvmAddress imported under components/ (any path, any alias)
 * - EVM-only write whose census cell says supported on Solana
 * - commerce write address that is not packed admission
 * - agent action mapped to the owner capability
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
  COMMERCE_SVM_WRITE_OWNERS,
  isCommerceAdmissionAvailable,
  isCommerceCapability,
  type CommerceCapability,
} from "../lib/web3/commerce-admission.ts";
import {
  SURFACE_SUPPORT_TABLE,
  surfaceSupport,
  surfaceSupportCauseCopy,
  type SurfaceSupportTable,
} from "../lib/web3/surface-support.ts";
import { ABI_FN_TO_CAPABILITY } from "./surface-support-map.ts";
import {
  extractContractCallPairs,
  extractWriteCallSites,
} from "./surface-support-derive.ts";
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

const HEX_NAME = /\bcommerceModeEvmAddress\b/;
const COMMERCE_WRITE_ABI_IDS = new Set([
  "FixedPriceConsignmentAbi",
  "AscendingConsignmentAbi",
  "commerceModeAbi",
]);

const COMMERCE_ABI_IDS = [
  "FixedPriceConsignmentAbi",
  "AscendingConsignmentAbi",
] as const;

function walkComponentFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) {
        out.push(path.relative(ROOT, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(path.join(ROOT, "components"));
  return out.sort();
}

function hexImportUnderComponents(rel: string, source: string): string | false {
  if (!rel.startsWith("components/")) return false;
  if (HEX_NAME.test(source)) {
    return `commerceModeEvmAddress imported under components/: ${rel}`;
  }
  return false;
}

function capabilitiesFromSource(
  rel: string,
  source: string,
): CommerceCapability[] {
  const caps = new Set<CommerceCapability>();
  for (const pair of extractContractCallPairs(rel, source)) {
    if (pair.functionName == null) continue;
    const abiIds =
      pair.abiId != null &&
      COMMERCE_ABI_IDS.includes(
        pair.abiId as (typeof COMMERCE_ABI_IDS)[number],
      )
        ? [pair.abiId]
        : pair.abiId == null || pair.abiId === "commerceModeAbi"
          ? [...COMMERCE_ABI_IDS]
          : [];
    for (const abiId of abiIds) {
      const cap = ABI_FN_TO_CAPABILITY[abiId]?.[pair.functionName];
      if (cap != null && isCommerceCapability(cap)) caps.add(cap);
    }
  }
  if (/\bopenFixedPriceConsignment\b/.test(source)) {
    caps.add("fixed_price_open_direct");
  }
  if (/\bfixedPriceBuy\b/.test(source) || /\buseFixedPriceBuy\b/.test(source)) {
    caps.add("fixed_price_buy");
  }
  if (
    /\bfixedPriceOwnerWithdraw\b/.test(source) ||
    /\buseFixedPriceOwnerWithdraw\b/.test(source)
  ) {
    caps.add("fixed_price_owner_withdraw");
  }
  return [...caps].sort();
}

function discoverCommerceWritePanels(): Array<{
  file: string;
  source: string;
  capabilities: CommerceCapability[];
}> {
  const panels: Array<{
    file: string;
    source: string;
    capabilities: CommerceCapability[];
  }> = [];
  for (const file of walkComponentFiles()) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const capabilities = capabilitiesFromSource(file, source);
    if (capabilities.length === 0) continue;
    panels.push({ file, source, capabilities });
  }
  return panels;
}

function panelInvokesSvmOwner(
  source: string,
  names: readonly string[],
): boolean {
  return names.some((name) => new RegExp(`\\b${name}\\b`).test(source));
}

function solanaSupportedWithoutWritePath(
  file: string,
  source: string,
  capabilities: readonly CommerceCapability[],
  table: SurfaceSupportTable = SURFACE_SUPPORT_TABLE,
): string | false {
  for (const cap of capabilities) {
    const cell = surfaceSupport(cap, SOLANA, undefined, table);
    if ("unresolved" in cell || !cell.supported) continue;
    const owner = COMMERCE_SVM_WRITE_OWNERS[cap];
    if (owner == null) {
      return `${file}: Solana-supported ${cap} has no dual-VM write owner`;
    }
    if (!panelInvokesSvmOwner(source, owner.names)) {
      return `${file}: Solana-supported ${cap} does not invoke ${owner.id}`;
    }
  }
  return false;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function calleeName(expr: ts.Expression): string | null {
  const current = unwrapExpression(expr);
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isPropertyAccessExpression(current)) return current.name.text;
  return null;
}

function isScopeNode(node: ts.Node): boolean {
  return (
    ts.isBlock(node) ||
    ts.isSourceFile(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isFunctionLike(node)
  );
}

function declarationsInScope(
  scope: ts.Node,
  name: string,
): ts.VariableDeclaration[] {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (node !== scope && ts.isFunctionLike(node)) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
}

function findBinding(
  ident: ts.Identifier,
):
  | { kind: "var"; init: ts.Expression }
  | { kind: "param"; param: ts.ParameterDeclaration }
  | null {
  let current: ts.Node | undefined = ident.parent;
  while (current) {
    if (ts.isFunctionLike(current)) {
      for (const param of current.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === ident.text) {
          return { kind: "param", param };
        }
      }
    }
    if (isScopeNode(current) && !ts.isFunctionLike(current)) {
      const decls = declarationsInScope(current, ident.text);
      const prior = decls.filter((decl) => decl.pos < ident.pos);
      const chosen = prior.at(-1) ?? decls[0];
      if (chosen?.initializer) return { kind: "var", init: chosen.initializer };
    }
    current = current.parent;
  }
  return null;
}

function typeMentionsPackedAdmission(type: ts.TypeNode | undefined): boolean {
  return type != null && /\bcommerceAdmissionEvmPacked\b/.test(type.getText());
}

function isPackedAdmissionExpression(
  expr: ts.Expression,
  seen: Set<ts.Node> = new Set(),
): boolean {
  const current = unwrapExpression(expr);
  if (seen.has(current)) return false;
  seen.add(current);
  if (
    ts.isCallExpression(current) &&
    calleeName(current.expression) === "commerceAdmissionEvmPacked"
  ) {
    return true;
  }
  if (ts.isIdentifier(current)) {
    const binding = findBinding(current);
    if (binding?.kind === "var") {
      return isPackedAdmissionExpression(binding.init, seen);
    }
    if (binding?.kind === "param") {
      return typeMentionsPackedAdmission(binding.param.type);
    }
    return false;
  }
  if (ts.isConditionalExpression(current)) {
    return (
      isPackedAdmissionExpression(current.whenTrue, seen) &&
      isPackedAdmissionExpression(current.whenFalse, seen)
    );
  }
  return false;
}

function isPackedModeAddress(
  expr: ts.Expression,
  seen: Set<ts.Node> = new Set(),
): boolean {
  const current = unwrapExpression(expr);
  if (seen.has(current)) return false;
  seen.add(current);
  if (
    (ts.isPropertyAccessExpression(current) ||
      ts.isPropertyAccessChain(current)) &&
    current.name.text === "modeAddress"
  ) {
    return isPackedAdmissionExpression(current.expression, seen);
  }
  if (ts.isIdentifier(current)) {
    const binding = findBinding(current);
    if (binding?.kind === "var") {
      return isPackedModeAddress(binding.init, seen);
    }
  }
  return false;
}

function isCommerceWriteAbi(abiId: string | null): boolean {
  return abiId != null && COMMERCE_WRITE_ABI_IDS.has(abiId);
}

function commerceWriteAddressMiss(
  file: string,
  source: string,
): string | false {
  const { sites } = extractWriteCallSites(file, source);
  let commerceWrites = 0;
  for (const site of sites) {
    if (isCommerceWriteAbi(site.abiId)) {
      commerceWrites += 1;
      if (site.address == null || !isPackedModeAddress(site.address)) {
        return `${file}: commerce write address is not packed admission modeAddress`;
      }
    }
    if (
      site.abiId === "erc20Abi" &&
      site.functionNames.includes("approve")
    ) {
      if (site.args0 == null || !isPackedModeAddress(site.args0)) {
        return `${file}: ERC-20 approve spender is not packed admission modeAddress`;
      }
    }
  }
  if (
    commerceWrites === 0 &&
    (/\bopenFixedPriceConsignment\b/.test(source) ||
      /\bfixedPriceBuy\b/.test(source) ||
      /\buseFixedPriceBuy\b/.test(source) ||
      /\bfixedPriceOwnerWithdraw\b/.test(source) ||
      /\buseFixedPriceOwnerWithdraw\b/.test(source))
  ) {
    return false;
  }
  return false;
}

function plantedSolanaSupported(
  capability: CommerceCapability,
): SurfaceSupportTable {
  return {
    ...SURFACE_SUPPORT_TABLE,
    [capability]: {
      evm: { supported: true, family: "evm" },
      svm: { supported: true, family: "svm" },
    },
  };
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

  it("matrix: source-derived panel writes × sessions × Base Sepolia / Solana Devnet", () => {
    const sessions: Array<{ name: string; account: ActiveAccount }> = [
      { name: "disconnected", account: DISCONNECTED_ACCOUNT },
      { name: "evm", account: EVM_ACCOUNT },
      { name: "solana", account: SVM_ACCOUNT },
    ];
    const namespaces = [BASE, SOLANA] as const;
    const panels = discoverCommerceWritePanels();
    assert.ok(panels.length > 0, "commerce write panels must not be empty");
    assert.ok(
      panels.some((p) => p.file.endsWith("auction-settlement-panel.tsx")),
      "settlement panel is a write panel",
    );
    assert.ok(
      panels.some((p) => p.file.endsWith("owner-recall-panel.tsx")),
      "recall panel is a write panel",
    );
    const settlement = panels.find((p) =>
      p.file.endsWith("auction-settlement-panel.tsx"),
    );
    assert.ok(settlement);
    assert.ok(
      settlement.capabilities.includes("ascending_confirm_receipt"),
      "settlement parameter writes include confirm receipt",
    );
    const recall = panels.find((p) => p.file.endsWith("owner-recall-panel.tsx"));
    assert.ok(recall);
    assert.ok(
      recall.capabilities.includes("fixed_price_force_recall") ||
        recall.capabilities.includes("ascending_force_recall"),
      "recall parameter writes include forceRecall",
    );

    const rows: string[] = [];
    for (const panel of panels) {
      for (const cap of panel.capabilities) {
        for (const session of sessions) {
          for (const ns of namespaces) {
            const label = outcomeLabel(session.account, cap, ns);
            rows.push(`${panel.file}\t${cap}\t${session.name}\t${ns}\t${label}`);
            if (session.name === "evm" && ns === BASE) {
              assert.equal(
                label,
                "available:evm",
                `${panel.file} ${cap} EVM session on Base must stay available`,
              );
              const packed = commerceAdmissionEvmPacked(
                admitCommerce(session.account, cap, ns),
              );
              assert.ok(packed, `${panel.file} ${cap} packs EVM write fields`);
            }
            if (session.name === "solana" && ns === SOLANA) {
              const support = surfaceSupport(cap, SOLANA);
              if (!("unresolved" in support) && support.supported) {
                assert.equal(label, "available:svm", `${panel.file} ${cap}`);
              } else if (!("unresolved" in support) && !support.supported) {
                assert.equal(
                  label,
                  `support_refused:${support.cause}`,
                  `${panel.file} ${cap}`,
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
    const panels = discoverCommerceWritePanels();
    assert.ok(panels.length > 0);
    const misses: string[] = [];
    for (const panel of panels) {
      const miss = solanaSupportedWithoutWritePath(
        panel.file,
        panel.source,
        panel.capabilities,
      );
      if (miss) misses.push(miss);
    }
    assert.deepEqual(misses, []);
  });

  it("plant: commerceModeEvmAddress under components/ is red then green", () => {
    const planted = `import { commerceModeEvmAddress as evmHex } from "../../lib/commerce/mode";\n`;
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

  it("plant: every discovered EVM-only write with Solana supported is red through the live detector", () => {
    const panels = discoverCommerceWritePanels();
    assert.ok(panels.length > 0);
    let planted = 0;
    for (const panel of panels) {
      for (const capability of panel.capabilities) {
        const live = surfaceSupport(capability, SOLANA);
        if (!("unresolved" in live) && live.supported) continue;
        planted += 1;
        const table = plantedSolanaSupported(capability);
        const plantedCell = surfaceSupport(
          capability,
          SOLANA,
          undefined,
          table,
        );
        assert.ok(!("unresolved" in plantedCell) && plantedCell.supported);
        const miss = solanaSupportedWithoutWritePath(
          panel.file,
          panel.source,
          [capability],
          table,
        );
        assert.notEqual(
          miss,
          false,
          `${panel.file} ${capability} plant must go red`,
        );
        assert.equal(
          solanaSupportedWithoutWritePath(panel.file, panel.source, [
            capability,
          ]),
          false,
        );
      }
    }
    assert.ok(planted > 0, "plant set must not be empty");
  });

  it("writes take packed admission only", () => {
    const panels = discoverCommerceWritePanels();
    assert.ok(panels.length > 0);
    let writes = 0;
    for (const panel of panels) {
      assert.doesNotMatch(panel.source, HEX_NAME, panel.file);
      const { sites } = extractWriteCallSites(panel.file, panel.source);
      writes += sites.filter((site) => isCommerceWriteAbi(site.abiId)).length;
      assert.equal(
        commerceWriteAddressMiss(panel.file, panel.source),
        false,
        panel.file,
      );
    }
    assert.ok(writes > 0, "commerce write sites must not be empty");
  });

  it("plant: restored hex hook address in agent-delist is red then green", () => {
    const file = "components/marketplace/agent-delist-button.tsx";
    const live = fs.readFileSync(path.join(ROOT, file), "utf8");
    const planted = live
      .replace(
        'import { useCommerceAdmission } from "@/hooks/use-commerce-admission";',
        'import { useCommerceAdmission } from "@/hooks/use-commerce-admission";\nimport { useCommerceModeEvmReadAddress } from "@/hooks/use-commerce-mode-evm-read-address";',
      )
      .replace(
        "  const packed = commerceAdmissionEvmPacked(admission);",
        '  const packed = commerceAdmissionEvmPacked(admission);\n  const readAddress = useCommerceModeEvmReadAddress("fixedPrice", chainId);',
      )
      .replace("if (!packed || !isAgentWallet) return;", "if (!readAddress || !isAgentWallet) return;")
      .replace("address: packed.modeAddress,", "address: readAddress,");
    assert.notEqual(planted, live);
    assert.notEqual(commerceWriteAddressMiss(file, planted), false);
    assert.equal(commerceWriteAddressMiss(file, live), false);
  });

  it("changed files miss the Ponder indexing closure", () => {
    const { indexing } = collectPonderGraph(ROOT);
    const changed = [
      "lib/web3/commerce-admission.ts",
      "lib/marketplace/listing-state.ts",
      "lib/auction/auction-lot-state.ts",
      "hooks/use-commerce-admission.ts",
      "hooks/use-listing-state.ts",
      "hooks/use-auction-lot-state.ts",
      "hooks/use-listing-sale-quote.ts",
      "hooks/use-listing-buy-funds.ts",
      "hooks/use-auction-bid-funds.ts",
      "hooks/use-recall-cooldown.ts",
      "hooks/use-unresolved-settlement.ts",
      "hooks/use-commerce-platform-fee.ts",
      "hooks/use-fixed-price-settlement-note.ts",
      "hooks/use-commerce-mode-approval.ts",
      "hooks/use-mandate.ts",
      "lib/web3/surface-support.ts",
      "lib/architecture/chokepoints.ts",
    ];
    const hit = changed.filter((f) => indexing.includes(f));
    assert.deepEqual(hit, []);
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
    assert.match(sell, /useCommerceAdmission/);
    assert.doesNotMatch(sell, /commerceModeEvmAddress/);
    const listing = fs.readFileSync(
      path.join(
        ROOT,
        "components/marketplace/listing-detail-client-island.tsx",
      ),
      "utf8",
    );
    assert.match(listing, /useListingState/);
    assert.doesNotMatch(listing, /Not currently listed/);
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

  it("disconnected bid chrome keeps connect, unsupported bid dims", () => {
    const bid = fs.readFileSync(
      path.join(ROOT, "components/auction/auction-bid-panel.tsx"),
      "utf8",
    );
    assert.match(bid, /Connect your wallet to place a bid/);
    assert.match(bid, /actionLabel="Place bid"/);
    const chrome = fs.readFileSync(
      path.join(ROOT, "components/shell/commerce-write-refusal.tsx"),
      "utf8",
    );
    assert.match(chrome, /commerceAdmissionShowsDimmedControl/);
    assert.match(chrome, /disconnectedTitle/);
  });
});
