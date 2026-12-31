/**
 * Caller-side listing settlement display — SOL stays SOL; native is the
 * all-zero key; a non-native SVM asset is never labelled SOL.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DENOMINATION_KIND } from "../lib/commerce/denomination.ts";
import {
  deriveListingAskingPrice,
  toAskingDisplaySource,
} from "../lib/commerce/listing-price-display.ts";
import {
  deriveListingAskingPriceForDisplay,
  formatListingSettlementAmount,
  isNativeSettlementAsset,
  SVM_NATIVE_SETTLEMENT_ASSET,
  toListingAskingDisplaySource,
} from "../lib/commerce/listing-settlement-display.ts";

const BASE = 84532;
const SOLANA = 2_000_040_168;
const SOL_PRICE = 1_000_000_000n;
const TOKEN_MINT = "TokenMint111111111111111111111111111111111";

describe("listing settlement display", () => {
  it("SVM native asking stays SOL and does not convert through ETH/USD", () => {
    const asking = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: SOL_PRICE,
      asset: SVM_NATIVE_SETTLEMENT_ASSET,
      chainId: SOLANA,
    });
    assert.equal(asking.status, "asset");
    if (asking.status !== "asset") return;
    assert.equal(asking.unitLabel, "SOL");
    assert.equal(asking.identity, "native");
    assert.equal(
      toListingAskingDisplaySource(asking, SOLANA, { ethUsd1e8: 300_000_000_000n }),
      null,
    );
    const formatted = formatListingSettlementAmount(
      SOLANA,
      asking.amount,
      asking.decimals,
      asking.unitLabel,
    );
    assert.match(formatted, /SOL/);
    assert.doesNotMatch(formatted, /ETH|USD|\$/);
  });

  it("plant: SVM native lot via ETH rate is red on the indexing owner; display owner stays SOL", () => {
    const indexing = deriveListingAskingPrice({
      denominationKind: DENOMINATION_KIND.Asset,
      price: SOL_PRICE,
      asset: SVM_NATIVE_SETTLEMENT_ASSET,
      chainId: SOLANA,
    });
    const plantedFx = toAskingDisplaySource(indexing, {
      ethUsd1e8: 300_000_000_000n,
    });
    assert.ok(plantedFx, "indexing owner converts unparsable SVM native via ETH/USD");
    const display = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: SOL_PRICE,
      asset: SVM_NATIVE_SETTLEMENT_ASSET,
      chainId: SOLANA,
    });
    assert.equal(
      toListingAskingDisplaySource(display, SOLANA, { ethUsd1e8: 300_000_000_000n }),
      null,
    );
  });

  it("SVM token lot is unresolved and is not native SOL", () => {
    const asking = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: SOL_PRICE,
      asset: TOKEN_MINT,
      chainId: SOLANA,
    });
    assert.equal(asking.status, "unresolved");
    assert.equal(isNativeSettlementAsset(SOLANA, TOKEN_MINT), false);
    assert.equal(isNativeSettlementAsset(SOLANA, SVM_NATIVE_SETTLEMENT_ASSET), true);
  });

  it("formats a non-SOL SVM unit as that unit, never SOL", () => {
    const formatted = formatListingSettlementAmount(SOLANA, 1_000_000n, 6, "USDC");
    assert.match(formatted, /USDC/);
    assert.doesNotMatch(formatted, /SOL/);
  });

  it("EVM native still converts through ETH/USD", () => {
    const asking = deriveListingAskingPriceForDisplay({
      denominationKind: DENOMINATION_KIND.Asset,
      price: SOL_PRICE,
      asset: "0x0000000000000000000000000000000000000000",
      chainId: BASE,
    });
    assert.equal(asking.status, "asset");
    const source = toListingAskingDisplaySource(asking, BASE, {
      ethUsd1e8: 300_000_000_000n,
    });
    assert.ok(source);
  });
});
