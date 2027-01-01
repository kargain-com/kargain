/**
 * Commerce mode resolution — presence is namespace-keyed, never hex-undefined.
 *
 * Pins: Solana registry modes are configured; three absence causes are distinct;
 * unresolved_namespace carries no namespace (never NaN); app|components|hooks
 * never call commerceModeAddress(; EVM hex identity equals resolveCommerceMode
 * address; auction island consumes the owner.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { commerceFactCauseCopy } from "@/lib/passport/commerce-fact";
import {
  COMMERCE_MODE_ABSENT_CAUSES,
  commerceModeAbsentCopy,
  commerceModeEvmAddress,
  hasCommerceMode,
  resolveCommerceMode,
  type CommerceModeResolution,
} from "@/lib/commerce/mode";
import {
  COMMERCIAL_ACTIVE,
  unresolvedNamespaceCopy,
  type CommercialRegistry,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { FIXTURE_SVM_STACK } from "./fixtures/commercial-svm-stack.ts";
import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOLANA_NS = 2_000_040_168;

const HEX_CALL = /\bcommerceModeAddress\s*\(/;

function assertNoFabricatedNamespace(result: CommerceModeResolution): void {
  if ("namespace" in result) {
    assert.equal(
      Number.isNaN(result.namespace),
      false,
      "resolution must never carry NaN as namespace",
    );
  }
}

describe("commerce mode resolution policy", () => {
  it("Solana commercial row: both modes configured with ProtocolOwner program ids", () => {
    const fp = resolveCommerceMode("fixedPrice", SOLANA_NS);
    const asc = resolveCommerceMode("ascending", SOLANA_NS);
    assert.equal(fp.status, "configured");
    assert.equal(asc.status, "configured");
    if (fp.status !== "configured" || asc.status !== "configured") return;
    assert.equal(
      fp.address,
      COMMERCIAL_ACTIVE[SOLANA_NS]!.fixedPriceConsignment,
    );
    assert.equal(
      asc.address,
      COMMERCIAL_ACTIVE[SOLANA_NS]!.ascendingConsignment,
    );
    assert.equal(hasCommerceMode("ascending", SOLANA_NS), true);
    assert.equal(
      commerceModeEvmAddress("ascending", SOLANA_NS),
      undefined,
      "hex accessor must stay undefined on SVM",
    );
    assertNoFabricatedNamespace(fp);
    assertNoFabricatedNamespace(asc);
  });

  it("unresolved_namespace: null / non-finite → cause arm without namespace field", () => {
    for (const input of [null, undefined, Number.NaN, Infinity, -Infinity] as const) {
      const result = resolveCommerceMode("ascending", input);
      assert.equal(result.status, "absent");
      if (result.status !== "absent") return;
      assert.equal(result.cause, "unresolved_namespace");
      assert.equal(
        "namespace" in result,
        false,
        "unresolved_namespace must omit namespace",
      );
      assertNoFabricatedNamespace(result);
      const copy = commerceModeAbsentCopy(result.cause);
      assert.ok(copy.length > 0);
      assert.match(copy, /not configured/i);
    }
  });

  it("mode_not_on_namespace: commercial stack without mode fields → absent + non-empty copy", () => {
    const bare: SvmCommercialActiveStack = {
      ...FIXTURE_SVM_STACK,
      fixedPriceConsignment: undefined,
      ascendingConsignment: undefined,
    };
    const ns = Number(bare.namespace);
    const registry: CommercialRegistry = {
      ...COMMERCIAL_ACTIVE,
      [ns]: bare,
    };
    const asc = resolveCommerceMode("ascending", ns, registry);
    assert.equal(asc.status, "absent");
    if (asc.status !== "absent") return;
    assert.equal(asc.cause, "mode_not_on_namespace");
    assert.equal(asc.namespace, ns);
    assertNoFabricatedNamespace(asc);
    const copy = commerceModeAbsentCopy(asc.cause);
    assert.ok(copy.length > 0);
    assert.match(copy, /not available/i);
    assert.equal(hasCommerceMode("ascending", ns, registry), false);
  });

  it("mode_address_unusable: garbage registry address → this cause, not mode_not_on_namespace", () => {
    const garbage: SvmCommercialActiveStack = {
      ...FIXTURE_SVM_STACK,
      ascendingConsignment: "!!!not-a-base58-pubkey!!!",
    };
    const ns = Number(garbage.namespace);
    const registry: CommercialRegistry = {
      ...COMMERCIAL_ACTIVE,
      [ns]: garbage,
    };
    const asc = resolveCommerceMode("ascending", ns, registry);
    assert.equal(asc.status, "absent");
    if (asc.status !== "absent") return;
    assert.equal(asc.cause, "mode_address_unusable");
    assert.notEqual(asc.cause, "mode_not_on_namespace");
    assert.equal(asc.namespace, ns);
    assertNoFabricatedNamespace(asc);
    const copy = commerceModeAbsentCopy(asc.cause);
    assert.ok(copy.length > 0);
    assert.match(copy, /cannot be used/i);
    assert.equal(hasCommerceMode("ascending", ns, registry), false);
  });

  it("commerceModeAbsentCopy exhaustive over COMMERCE_MODE_ABSENT_CAUSES", () => {
    for (const cause of COMMERCE_MODE_ABSENT_CAUSES) {
      const copy = commerceModeAbsentCopy(cause);
      assert.ok(copy.length > 0, `empty copy for ${cause}`);
    }
  });

  it("constructed: treating a configured Solana mode as hex-absent is red", () => {
    const asc = resolveCommerceMode("ascending", SOLANA_NS);
    assert.equal(asc.status, "configured");
    const hexUndefined = commerceModeEvmAddress("ascending", SOLANA_NS) == null;
    assert.equal(hexUndefined, true, "hex is undefined on SVM by design");
    // Presence must not follow the hex lie:
    assert.equal(
      hasCommerceMode("ascending", SOLANA_NS),
      true,
      "hasCommerceMode must not inherit hex undefined",
    );
    assert.notEqual(
      hasCommerceMode("ascending", SOLANA_NS),
      !hexUndefined,
      "configured presence ≠ hex presence on SVM",
    );
  });

  it("EVM identity: resolve address equals the registry stack field on hub and spoke", () => {
    for (const chainId of [84532, 11155111] as const) {
      for (const mode of ["fixedPrice", "ascending"] as const) {
        const resolved = resolveCommerceMode(mode, chainId);
        const stack = COMMERCIAL_ACTIVE[chainId]!;
        const hex =
          mode === "fixedPrice"
            ? stack.fixedPriceConsignment
            : stack.ascendingConsignment;
        assert.equal(resolved.status, "configured");
        assert.equal(commerceModeEvmAddress(mode, chainId), hex);
        if (resolved.status !== "configured") continue;
        assert.equal(resolved.address, hex);
        assertNoFabricatedNamespace(resolved);
      }
    }
  });

  it("app|components|hooks never call commerceModeAddress(", () => {
    const scan = scanProductSources((rel, source) => {
      if (
        !rel.startsWith("app/") &&
        !rel.startsWith("components/") &&
        !rel.startsWith("hooks/")
      ) {
        return false;
      }
      if (!HEX_CALL.test(source)) return false;
      return "commerceModeAddress( is banned in surfaces — use resolveCommerceMode / commerceModeEvmAddress";
    });
    assertCleanProductScan(scan);
  });

  it("constructed: commerceModeAddress( detector reddens planted surface source", () => {
    const clean = "const x = resolveCommerceMode(\"ascending\", chainId);\n";
    const dirty = `${clean}const mode = commerceModeAddress("ascending", chainId);\n`;
    assert.equal(HEX_CALL.test(clean), false);
    assert.equal(HEX_CALL.test(dirty), true);
  });

  it("auction island consumes resolveCommerceMode; absent renders copy, not hex null", () => {
    const island = fs.readFileSync(
      path.join(ROOT, "components/auction/auction-detail-client-island.tsx"),
      "utf8",
    );
    const owner = fs.readFileSync(
      path.join(ROOT, "hooks/use-auction-lot-state.ts"),
      "utf8",
    );
    assert.match(island, /useAuctionLotState/);
    assert.match(owner, /resolveCommerceMode\s*\(\s*["']ascending["']/);
    assert.match(island, /auctionLotStateCopy/);
    assert.doesNotMatch(island, /\bcommerceModeAddress\s*\(/);
    assert.doesNotMatch(
      island,
      /if\s*\(\s*!mode\s*\)\s*return\s+null/,
      "must not gate presence on hex mode variable",
    );
    assert.match(island, /auctionLotState\.status\s*===\s*["']mode_absent["']/);
  });

  it("listing auction hint uses hasCommerceMode in the page-block owner", () => {
    const owner = fs.readFileSync(
      path.join(ROOT, "lib/marketplace/listing-page-blocks.ts"),
      "utf8",
    );
    const island = fs.readFileSync(
      path.join(ROOT, "components/marketplace/listing-detail-client-island.tsx"),
      "utf8",
    );
    assert.match(owner, /hasCommerceMode\s*\(\s*["']ascending["']/);
    assert.match(island, /listingPassportBlocks/);
    assert.match(island, /blocks\.auctionHint/);
    assert.doesNotMatch(island, /\bcommerceModeAddress\s*\(/);
    assert.doesNotMatch(owner, /\bcommerceModeAddress\s*\(/);
    assert.equal(hasCommerceMode("ascending", SOLANA_NS), true);
  });
});

/** Exact chrome sentence owned solely by unresolvedNamespaceCopy. */
const UNRESOLVED_NAMESPACE_SENTENCE = unresolvedNamespaceCopy();

/**
 * Product file that embeds the unresolved-namespace sentence outside the owner.
 * Exported so the plant can call the same helper as the live scan.
 */
export function findUnresolvedNamespaceSentenceLiteralHits(
  _rel: string,
  source: string,
): string | false {
  if (source.includes(JSON.stringify(UNRESOLVED_NAMESPACE_SENTENCE))) {
    return `re-inlined unresolved_namespace sentence (sole owner: lib/web3/commercial-active.ts unresolvedNamespaceCopy): ${UNRESOLVED_NAMESPACE_SENTENCE}`;
  }
  return false;
}

describe("unresolvedNamespaceCopy sole owner", () => {
  it("commerce-fact and commerce-mode both delegate to unresolvedNamespaceCopy", () => {
    assert.equal(
      unresolvedNamespaceCopy(),
      "This network is not configured in the app.",
    );
    assert.equal(
      commerceModeAbsentCopy("unresolved_namespace"),
      unresolvedNamespaceCopy(),
    );
    assert.equal(
      commerceFactCauseCopy("unresolved_namespace"),
      unresolvedNamespaceCopy(),
    );
  });

  it("product tree never re-inlines unresolved-namespace sentence (planted copy red then green)", () => {
    const owners = ["lib/web3/commercial-active.ts"];
    const planted = `export const bad = ${JSON.stringify(UNRESOLVED_NAMESPACE_SENTENCE)};\n`;
    assert.equal(
      findUnresolvedNamespaceSentenceLiteralHits(
        "lib/passport/commerce-fact.ts",
        planted,
      ) !== false,
      true,
      "planted re-inline must be detected",
    );
    assert.equal(
      findUnresolvedNamespaceSentenceLiteralHits(
        "lib/commerce/mode.ts",
        planted,
      ) !== false,
      true,
      "planted re-inline in mode must be detected",
    );
    assert.throws(
      () =>
        assertCleanProductScan(
          {
            filesRead: 1,
            violations: [
              {
                path: "lib/passport/commerce-fact.ts",
                reason: findUnresolvedNamespaceSentenceLiteralHits(
                  "lib/passport/commerce-fact.ts",
                  planted,
                ) as string,
              },
            ],
            unreadable: [],
          },
          { owners, allowEmptyTargets: true },
        ),
      /re-inlined unresolved_namespace sentence/,
    );

    const scan = scanProductSources(
      findUnresolvedNamespaceSentenceLiteralHits,
      { owners },
    );
    assertCleanProductScan(scan, { owners });
  });
});
