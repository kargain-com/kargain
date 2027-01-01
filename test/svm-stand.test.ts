/**
 * S3 local cross-VM stand — host simulation always; live Core CPI when LIVE=1.
 *
 * Host (default): dumb relay + both-direction payload path (no Hardhat / no validator).
 * Live (`KARGAIN_SVM_STAND_LIVE=1`): require local validator; fail if Core CPI round-trip fails.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertPayloadUnchanged,
  relayCopyPayload,
} from "../svm/stand/dumb-relay.ts";
import {
  assertClearBeforeState,
  refuseReceiveCorruptedCompose,
  refuseReceiveWithoutCompose,
  runBothDirectionHostRoundTrip,
} from "../svm/stand/host-sim.ts";
import {
  STAND_EVM_NAMESPACE,
  STAND_SVM_NAMESPACE,
} from "../svm/stand/constants.ts";
import {
  probeValidator,
  runLiveSvmRoundTrip,
} from "../svm/stand/live-roundtrip.ts";
import {
  probeValidator as probePermissionlessMintValidator,
  runLivePermissionlessMint,
} from "../svm/stand/live-permissionless-mint.ts";
import {
  probeValidator as probeProductMintValidator,
  runLiveProductMint,
} from "../svm/stand/live-product-mint.ts";
import { runLiveVerifierFlow } from "../svm/stand/live-verifier-flow.ts";
import {
  probeValidator as probeMoneyValidator,
  runLiveMoneyPayoutProof,
} from "../svm/stand/live-money-payout.ts";
import {
  probeValidator as probeConsignmentValidator,
  runLiveConsignmentAutomaton,
} from "../svm/stand/live-consignment-automaton.ts";
import {
  probeValidator as probeCoreCustodyValidator,
  runLiveCoreCustody,
} from "../svm/stand/live-core-custody.ts";
import {
  probeValidator as probeFixedPriceValidator,
  runLiveFixedPrice,
} from "../svm/stand/live-fixed-price.ts";
import { runLiveProductFixedPrice } from "../svm/stand/live-product-fixed-price.ts";
import {
  probeValidator as probeAscendingValidator,
  runLiveAscending,
} from "../svm/stand/live-ascending.ts";
import {
  STAND_PRELOAD_FIXTURES,
  STAND_PRELOAD_PROGRAMS,
  type StandArtifactBindings,
} from "../svm/stand/stand-artifact-bindings.ts";
import { testnetMinStakeLamports } from "../lib/web3/min-stake-sol.ts";

const LIVE = process.env.KARGAIN_SVM_STAND_LIVE === "1";
const LIVE_EVM = process.env.KARGAIN_SVM_STAND_EVM === "1";

describe("svm-stand host simulation", () => {
  it("dumb relay copies payload bytes without mutation", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const packet = {
      srcEid: 1,
      dstEid: 40168,
      sender: new Uint8Array(32).fill(9),
      nonce: 1n,
      guid: new Uint8Array(32).fill(8),
      payload,
    };
    const out = relayCopyPayload(packet);
    assertPayloadUnchanged(packet.payload, out.payload);
    out.payload[0] = 99;
    assert.equal(packet.payload[0], 1, "source buffer must stay intact");
  });

  it("clear-before-state refuses state-first", () => {
    assert.throws(() => assertClearBeforeState(["state"]), /before endpoint clear/);
    assert.throws(() => assertClearBeforeState([]), /missing endpoint clear/);
    assertClearBeforeState(["cleared", "state"]);
  });

  it("receive fail-closed without compose and on corrupted compose", () => {
    const a = refuseReceiveWithoutCompose(STAND_SVM_NAMESPACE);
    assert.equal(a.error, "ComposeRequired");
    const b = refuseReceiveCorruptedCompose(STAND_SVM_NAMESPACE);
    assert.equal(b.error, "ComposeUndecodable");
  });

  it("both-direction round trip: trust reset, URI travels, records stay", () => {
    const result = runBothDirectionHostRoundTrip({ priorHomeStatus: "VERIFIED" });
    assert.equal(result.verificationResetOnReturn, true);

    const mint = result.steps.find((s) => s.name === "mint_home_evm")!;
    assert.equal(mint.evm.status, "UNVERIFIED");
    assert.equal(mint.evm.recordCount, 1);

    const foreign = result.steps.find((s) => s.name === "receive_svm_mint_foreign")!;
    assert.equal(foreign.svm.status, "UNVERIFIED");
    assert.equal(foreign.svm.uri, mint.evm.uri);
    assert.equal(foreign.clearBeforeState, true);
    // Home remains locked on EVM while abroad
    assert.equal(foreign.evm.custodyLocked, true);
    assert.equal(foreign.evm.status, "VERIFIED");

    const afterNote = result.steps.find((s) => s.name === "svm_local_record")!;
    assert.equal(afterNote.svm.recordCount, 1);
    assert.equal(afterNote.evm.recordCount, 2); // mint + verify stayed on EVM

    const unlocked = result.steps.find((s) => s.name === "receive_evm_unlock_home")!;
    assert.equal(unlocked.evm.status, "UNVERIFIED");
    assert.equal(unlocked.evm.custodyLocked, false);
    assert.equal(unlocked.svm.burned, true);
    assert.equal(unlocked.svm.recordCount, 1);
    assert.equal(unlocked.evm.recordCount, 2);

    assert.ok(result.outboundPayload.length > 64);
    assert.ok(result.returnPayload.length > 64);
  });

  it("return from never-verified home does not claim VerificationReset", () => {
    const result = runBothDirectionHostRoundTrip({ priorHomeStatus: "UNVERIFIED" });
    assert.equal(result.verificationResetOnReturn, false);
    const unlocked = result.steps.find((s) => s.name === "receive_evm_unlock_home")!;
    assert.equal(unlocked.evm.status, "UNVERIFIED");
  });

  it("namespaces distinguish home vs foreign receive kinds", () => {
    const result = runBothDirectionHostRoundTrip();
    assert.notEqual(STAND_EVM_NAMESPACE, STAND_SVM_NAMESPACE);
    const foreign = result.steps.find((s) => s.name === "receive_svm_mint_foreign")!;
    assert.equal(foreign.svm.assetExists, true);
    const unlocked = result.steps.find((s) => s.name === "receive_evm_unlock_home")!;
    assert.equal(unlocked.evm.assetExists, true);
  });
});

describe("svm-stand live Core CPI round trip", () => {
  it(
    LIVE
      ? "EVM-wire ONFT → SVM mint + home lock/unlock via Core CPI"
      : "live path skipped (set KARGAIN_SVM_STAND_LIVE=1 + ./svm/stand/start-validator.sh)",
    { skip: !LIVE },
    async () => {
      const ready = await probeValidator("http://127.0.0.1:8899");
      if (!ready) {
        throw new Error(
          "KARGAIN_SVM_STAND_LIVE=1 but solana-test-validator not reachable at 127.0.0.1:8899 — start ./svm/stand/start-validator.sh",
        );
      }

      const result = await runLiveSvmRoundTrip();
      assertStandArtifactBindings(result.artifacts);
      logStandArtifacts("roundtrip", result.artifacts);
      assert.equal(result.relayIdentityOk, true);
      assert.equal(result.foreignAssetLive, true);
      assert.equal(result.homeUnlocked, true);
      assert.equal(result.homeStatusAfterUnlock, 0, "UNVERIFIED after unlock");
      assert.equal(result.uriTravelled, true);
      assert.ok(
        result.receiveBaseCu != null && result.receiveBaseCu > 0,
        "receive base CU with no extra PDA try should be measured",
      );
      assert.ok(result.receiveAssetExtraCu != null && result.receiveStateExtraCu != null);
      const assetExtraCost = result.receiveAssetExtraCu! - result.receiveBaseCu!;
      const stateExtraCost = result.receiveStateExtraCu! - result.receiveBaseCu!;
      console.warn(
        `[svm-stand] receive base=${result.receiveBaseCu} assetExtra=${result.receiveAssetExtraCu} stateExtra=${result.receiveStateExtraCu} assetTry=${assetExtraCost} stateTry=${stateExtraCost}`,
      );
      assert.ok(
        assetExtraCost <= 2_000,
        `one extra asset try cost ${assetExtraCost} CU, more than one derivation`,
      );
      assert.ok(
        stateExtraCost <= 2_000,
        `one extra state try cost ${stateExtraCost} CU, more than one derivation`,
      );
      assert.ok(
        result.foreignMintTxSize != null && result.foreignMintTxSize > 0,
        "foreign-mint tx size should be measured",
      );
      assert.ok(
        result.foreignMintTxSize! <= 1232,
        `mock foreign-mint tx ${result.foreignMintTxSize} must fit Solana packet 1232`,
      );
      console.warn(
        `\n[svm-stand] live PASS uri=${result.liveUriLen}B foreignMintCu=${result.foreignMintCu} foreignMintTxSize=${result.foreignMintTxSize} (mock 13-meta) homeUnlockCu=${result.homeUnlockCu}\n`,
      );

      const permReady = await probePermissionlessMintValidator("http://127.0.0.1:8899");
      if (!permReady) {
        throw new Error("validator lost health before permissionless mint proof");
      }
      const perm = await runLivePermissionlessMint();
      assertStandArtifactBindings(perm.artifacts);
      assert.equal(perm.artifacts.programs.kar_passport.sha256, result.artifacts.programs.kar_passport.sha256);
      assert.equal(perm.payerEqualsAuthority, false);
      assert.equal(perm.frozen, false);
      assert.equal(perm.passportStatus, 0, "UNVERIFIED");
      assert.equal(perm.nextTokenIdAdvanced, true);
      assert.equal(perm.freezeAuthority, perm.gatewayFreeze);
      assert.equal(perm.refusals.foreignFreeze, "InvalidSeeds");
      assert.equal(perm.refusals.ownerIsGateway, "InvalidReceiver");
      assert.equal(typeof perm.refusals.foreignFreezeIndex, "number");
      assert.equal(typeof perm.refusals.ownerIsGatewayIndex, "number");
      assert.equal(
        typeof perm.artifacts.programs.kar_gateway.overridden,
        "boolean",
      );
      console.warn(
        `\n[svm-stand] permissionless-mint PASS payer≠authority freeze=${perm.freezeAuthority.slice(0, 8)}… ` +
          `refusals InvalidSeeds@${perm.refusals.foreignFreezeIndex}+InvalidReceiver@${perm.refusals.ownerIsGatewayIndex} ` +
          `gateway.overridden=${perm.artifacts.programs.kar_gateway.overridden}\n`,
      );

      const productMintReady = await probeProductMintValidator("http://127.0.0.1:8899");
      if (!productMintReady) {
        throw new Error("validator lost health before product mint proof");
      }
      const productMint = await runLiveProductMint();
      assertStandArtifactBindings(productMint.artifacts);
      assert.equal(
        productMint.happy.plannedTokenId,
        productMint.happy.landedTokenId,
      );
      assert.ok(productMint.happy.signature.length > 0);
      assert.equal(
        productMint.concurrencySkipPreflight.cause,
        "mint_sequence_advanced",
      );
      assert.equal(
        "concurrency" in productMint,
        false,
        "LiveProductMintProof.concurrency alias must stay deleted",
      );
      assert.equal(
        productMint.concurrencyPreflight.cause,
        "mint_sequence_advanced",
      );
      assert.equal(productMint.expired.kind, "expired");
      assert.equal(productMint.attribution.landedKind, "custom_unattributed");
      assert.ok(productMint.attribution.failingProgram.length > 0);
      // Real A/B race: concurrency planned is after happy landed (not the override seam).
      assert.notEqual(
        productMint.concurrencySkipPreflight.plannedTokenId,
        productMint.happy.landedTokenId,
      );
      assert.notEqual(
        productMint.concurrencySkipPreflight.nextTokenIdAfter,
        productMint.concurrencySkipPreflight.plannedTokenId,
      );
      console.warn(
        `\n[svm-stand] product-mint PASS sig=${productMint.happy.signature.slice(0, 12)}… ` +
          `id=${productMint.happy.landedTokenId} concurrency=${productMint.concurrencySkipPreflight.cause} ` +
          `stale=${productMint.concurrencySkipPreflight.plannedTokenId} next=${productMint.concurrencySkipPreflight.nextTokenIdAfter} ` +
          `expired=${productMint.expired.kind} attrProgram=${productMint.attribution.failingProgram.slice(0, 8)}…\n`,
      );

      const verifier = await runLiveVerifierFlow({ reuseInited: true });
      assertStandArtifactBindings(verifier.artifacts);
      assert.equal(verifier.artifacts.programs.kar_passport.sha256, result.artifacts.programs.kar_passport.sha256);
      assert.equal(verifier.joined, true);
      assert.equal(verifier.verified, true);
      assert.equal(verifier.left, true);
      assert.equal(verifier.passClosed, true);
      assert.equal(verifier.claimed, true);
      assert.equal(
        verifier.claimedAmount,
        testnetMinStakeLamports(),
        "claimed principal must equal stated min stake (from stake record)",
      );
      assert.equal(
        verifier.minStakePin.solLamports,
        testnetMinStakeLamports().toString(),
      );
      console.warn(
        `\n[svm-stand] verifier PASS joinCu=${verifier.joinCu} verifyCu=${verifier.verifyCu} ` +
          `claimed=${verifier.claimedAmount} minStake=${verifier.minStakePin.solLamports} lamports\n`,
      );

      const moneyReady = await probeMoneyValidator("http://127.0.0.1:8899");
      if (!moneyReady) {
        throw new Error("validator lost health before money payout proof");
      }
      const money = await runLiveMoneyPayoutProof();
      assertStandArtifactBindings(money.artifacts);
      assert.equal(money.artifacts.gitHead, result.artifacts.gitHead);
      assert.equal(money.absentCase.settled, true);
      assert.equal(money.absentCase.claimAmount, 700n);
      assert.equal(money.absentCase.withdrawn, 700n);
      assert.equal(money.frozenCase.inboundBlocked, true);
      assert.equal(money.frozenCase.claimAmount, 500n);
      assert.equal(money.frozenCase.withdrawn, 500n);
      console.warn(
        `\n[svm-stand] money-payout PASS absent→claim→withdraw; frozen→claim→withdraw (inbound 0x11)\n`,
      );

      const consignReady = await probeConsignmentValidator("http://127.0.0.1:8899");
      if (!consignReady) {
        throw new Error("validator lost health before consignment automaton proof");
      }
      const consign = await runLiveConsignmentAutomaton();
      assertStandArtifactBindings(consign.artifacts);
      assert.equal(
        consign.artifacts.programs.consignment_harness.sha256,
        result.artifacts.programs.consignment_harness.sha256,
      );
      assert.equal(consign.mandateOpen.phase, 1, "Offered");
      assert.equal(consign.mandateOpen.floor, 700n);
      assert.equal(consign.mandateOpen.feeBps, 250);
      assert.equal(consign.setPriceOk, 1200n);
      assert.equal(consign.refusals.belowFloor, 57);
      assert.equal(consign.refusals.cannotRaiseFloor, 86);
      assert.equal(consign.refusals.cooldown, 94);
      assert.equal(consign.recallForce.phase, 3, "Returned");
      assert.equal(consign.settle.phase, 2, "Closed");
      assert.equal(consign.settle.platformDelta, 25n);
      assert.equal(consign.settle.sellerDelta, 700n);
      assert.equal(consign.settle.agentDelta, 275n);
      assert.equal(
        consign.settle.platformDelta + consign.settle.sellerDelta + consign.settle.agentDelta,
        consign.settle.settled,
      );
      console.warn(
        `\n[svm-stand] consignment-automaton PASS open/mandate/amend/concessions/recall/settle ` +
          `P=${consign.settle.platformDelta} O=${consign.settle.sellerDelta} A=${consign.settle.agentDelta}\n`,
      );

      const coreCustodyReady = await probeCoreCustodyValidator("http://127.0.0.1:8899");
      if (!coreCustodyReady) {
        throw new Error("validator lost health before Core custody proof");
      }
      const coreCustody = await runLiveCoreCustody();
      assertStandArtifactBindings(coreCustody.artifacts);
      assert.equal(
        coreCustody.artifacts.programs.consignment_harness.sha256,
        result.artifacts.programs.consignment_harness.sha256,
      );
      assert.equal(coreCustody.factB.assetFrozen, 137);
      assert.equal(coreCustody.factB.coreInvalidAuthority, 9);
      assert.equal(coreCustody.negatives.foreignDelegate, 138);
      assert.equal(coreCustody.negatives.wrongToken, "InvalidSeeds");
      assert.equal(coreCustody.negatives.unsignedOwner, "MissingRequiredSignature");
      assert.equal(
        coreCustody.custodyToRecipient.transferDelegateAuthorityType,
        "Owner",
      );
      console.warn(
        `\n[svm-stand] core-custody PASS owner→custody, delegate→custody, custody→recipient ` +
          `fact(a)=Owner fact(b)=AssetFrozen+InvalidAuthority negatives ok\n`,
      );

      const fpReady = await probeFixedPriceValidator("http://127.0.0.1:8899");
      if (!fpReady) {
        throw new Error("validator lost health before FixedPrice proof");
      }
      const fp = await runLiveFixedPrice();
      assertStandArtifactBindings(fp.artifacts);
      assert.equal(
        fp.artifacts.programs.kar_fixed_price.sha256,
        result.artifacts.programs.kar_fixed_price.sha256,
      );
      assert.equal(fp.nativeBuy.phase, 2, "Closed");
      assert.equal(fp.nativeBuy.platformDelta, 25n);
      assert.equal(fp.nativeBuy.sellerDelta, 975n);
      assert.equal(
        fp.nativeBuy.platformDelta + fp.nativeBuy.sellerDelta + fp.nativeBuy.agentDelta,
        fp.nativeBuy.price,
      );
      assert.equal(fp.fiatRefuseCode, 133); // CurrencyNotAvailableOnChain
      assert.equal(fp.unboundOpenCode, 140); // PassportProgramUnbound
      assert.equal(fp.rebindCode, "AccountAlreadyInitialized");
      assert.equal(fp.frozenOpenCode, 79); // NotPassportOwner after real Send
      assert.equal(fp.grantNotPassportOwnerCode, 79); // Grant non-owner without delegate
      assert.equal(fp.frozenCustodyLocked, true);
      assert.equal(fp.frozenPermanentFreeze, true);
      assert.equal(fp.registryMissCode, 71); // ModeNotEncumbranceSource
      assert.equal(fp.retiredIxCode, 141); // HarnessInstructionRetired
      assert.equal(fp.forceSeedRetiredCode, 141); // ForceSeedPriceAccount retired
      assert.equal(fp.invalidFeedCode, 129); // InvalidFeed wrong owner
      assert.ok(fp.pricePath === "clone" || fp.pricePath === "fixture");
      assert.ok(Number.isFinite(fp.pricePublishTime));
      assert.ok(fp.priceStalenessTolerance >= 60 && fp.priceStalenessTolerance <= 259_200);
      assert.equal(fp.leaveChainSendWhileLive, 37); // LeaveChainRefused
      assert.equal(fp.leaveChainMaySimulateCustom, 37); // product May simulate
      assert.equal(fp.leaveChainSendAfterClose, null);
      assert.equal(fp.fiatNoFeedCode, 124); // PaymentTokenFeedRequired
      assert.equal(fp.staleBuyCode, 122);
      assert.equal(fp.wideConfCode, 131);
      assert.equal(fp.badOracleCode, 123);
      assert.equal(fp.fiatFresh.phase, 2);
      assert.equal(fp.fiatFresh.buyerOwns, true);
      assert.ok(fp.fiatFresh.expectedAssetAmt > 0);
      // D-27: agented Margin fiat floor rewrite — outer recomputes expectedFloorAsset
      {
        const P = 150_0000_0000n;
        const F = 100_0000_0000n;
        const A = BigInt(fp.fiatAgented.amount);
        const fee = 250n;
        const baseFiat = P - (P * fee) / 10_000n;
        const baseAsset = A - (A * fee) / 10_000n;
        const expectedFloorAsset = (baseAsset * F) / baseFiat;
        assert.equal(fp.fiatAgented.floorBefore, F);
        assert.equal(fp.fiatAgented.amount, A);
        assert.equal(fp.fiatAgented.expectedFloorAsset, expectedFloorAsset);
        // Sold clears durable floor; D-27 rewrite is proven by ownerDelta.
        assert.equal(fp.fiatAgented.floorAfter, 0n);
        assert.equal(fp.fiatAgented.ownerDelta, expectedFloorAsset);
        assert.equal(fp.fiatAgented.platformDelta, (A * fee) / 10_000n);
        assert.equal(
          fp.fiatAgented.platformDelta + fp.fiatAgented.ownerDelta + fp.fiatAgented.agentDelta,
          A,
        );
      }
      assert.equal(fp.external.platformDelta, 0n);
      assert.equal(fp.external.sellerDelta, 0n);
      assert.equal(fp.external.escrowDelta, 0n);
      assert.equal(fp.pauseOpenCode, 76);
      assert.equal(fp.pauseBuyCode, 76);
      assert.equal(fp.pauseExternalPhase, 2);
      assert.equal(fp.softRevokeBuyPhase, 2);
      assert.equal(fp.splBuySettledTotal, 1000n);
      assert.equal(fp.admittedDecimals, fp.chainMintDecimals);
      assert.equal(fp.transferFeeRefuseCode, 69);
      assert.equal(fp.leaveChainWhileLive, 37); // LeaveChainRefused
      assert.equal(fp.leaveChainMaySimulateCustom, 37); // product May simulate
      assert.equal(fp.leaveChainAfterClose, null);
      assert.equal(fp.revokeOpenCode, 84); // NoMandate
      assert.equal(fp.transferDelegateAfterRevoke, true);
      {
        const owed = [
          "Bind",
          "OpenDirect",
          "OpenFromMandate",
          "Grant",
          "Revoke",
          "SetPrice",
          "LowerFloor",
          "LowerCommission",
          "RequestRecall",
          "ForceRecall",
          "OwnerWithdraw",
          "AgentWithdraw",
          "Buy native direct",
          "Buy SPL direct",
          "Buy native agented",
          "Buy SPL agented",
          "ConfirmExternalPayment",
        ] as const;
        for (const name of owed) {
          assert.ok(fp.ixBudget[name], `ixBudget missing ${name}`);
          assert.ok(fp.ixBudget[name]!.accounts > 0);
          assert.ok(fp.ixBudget[name]!.legacyTx > 0);
        }
        assert.equal(fp.ixBudgetHeaviest, "Buy SPL agented");
        assert.ok(fp.ixBudget["Buy SPL agented"]!.legacyTx > 1232);
        assert.ok(fp.ixBudget["Buy SPL agented"]!.versionedTx != null);
      }
      console.warn(
        `\n[svm-stand] fixed-price PASS native / fiat gates+fresh / agented D-27 / external / pause / soft-revoke / admit / delivery / TransferFee / May LeaveChain / Revoke+delegate / corrects unbound·rebind·frozen·registry·retired / ixBudget\n`,
      );

      const ascReady = await probeAscendingValidator("http://127.0.0.1:8899");
      if (!ascReady) {
        throw new Error("validator lost health before Ascending proof");
      }
      const asc = await runLiveAscending();
      assertStandArtifactBindings(asc.artifacts);
      assert.equal(
        asc.artifacts.programs.kar_ascending.sha256,
        result.artifacts.programs.kar_ascending.sha256,
      );
      assert.equal(asc.openRefuse.passportNotVerified, 121);
      assert.equal(asc.openRefuse.badDuration, 102);
      assert.equal(asc.openRefuse.protectionOutOfBounds, 103);
      assert.equal(asc.openRefuse.badReserve, 105);
      assert.equal(asc.stubRefuse.openDirect, 95);
      assert.equal(asc.stubRefuse.setPrice, 96);
      assert.ok(asc.firstBidEndsAt > 0n);
      assert.equal(asc.bidRefuse.fromSeller, 106);
      assert.equal(asc.bidRefuse.tooLow, 108);
      assert.equal(asc.refundDelta, 1000n);
      assert.equal(asc.settle.auctionClosed, true);
      assert.equal(asc.settle.holdActive, true);
      assert.equal(asc.settle.escrowDelta, 0n);
      assert.equal(asc.settle.gross, 1060n);
      assert.equal(asc.settleRent.holdAfter, asc.settleRent.holdRentExempt);
      assert.equal(asc.settleRent.escrowDelta, 0n);
      assert.equal(
        asc.settleRent.payerDelta +
          asc.settleRent.holdAfter +
          asc.settleRent.answerLeaveAfter +
          asc.settleRent.answerOpenAfter +
          asc.settleRent.settleTxFee,
        asc.settleRent.auctionBefore,
        `payerΔ + hold + answers + fee === auctionBefore (fee=${asc.settleRent.settleTxFee})`,
      );
      assert.equal(asc.platformRecipientFamily.missingUnreachable, true);
      assert.equal(asc.platformRecipientFamily.wrongCode, 63);
      assert.equal(asc.platformRecipientFamily.moneyCrateMissingUnit, true);
      assert.equal(asc.negatives.WrongPlatformRecipient, 63);

      const productFp = await runLiveProductFixedPrice();
      assertStandArtifactBindings(productFp.artifacts);
      assert.equal(
        productFp.artifacts.programs.kar_fixed_price.sha256,
        result.artifacts.programs.kar_fixed_price.sha256,
      );
      assert.ok(productFp.open.computeUnits > 0n);
      assert.ok(productFp.open.bytes > 0n);
      assert.ok(productFp.withdraw.computeUnits > 0n);
      assert.ok(productFp.buy.computeUnits > 0n);
      assert.ok(productFp.secondBuy.computeUnits > 0n);
      assert.equal(productFp.buy.buyerDelta, productFp.buy.disclosureTotal);
      assert.ok(productFp.withdraw.leaveLamportsBefore > 0n);
      assert.ok(productFp.withdraw.openLamportsBefore > 0n);
      assert.ok(productFp.buy.escrowLamports > 0n);
      assert.equal(productFp.secondBuy.escrowRent, 0n);
      assert.ok(productFp.secondBuy.escrowLamportsBefore > 0n);
      assert.equal(
        productFp.secondBuy.escrowLamportsAfter,
        productFp.secondBuy.escrowLamportsBefore,
      );
      assert.equal(productFp.closedBuy.phase, 3);
      assert.equal(productFp.raisedAfterSign.custom, 147);
      const buyProjected =
        Number(productFp.buy.computeUnits) + 42 * 1500;
      const withdrawProjected =
        Number(productFp.withdraw.computeUnits) + 25 * 1500;
      assert.ok(
        buyProjected <= 200_000,
        `BuyWithLimit CU ${productFp.buy.computeUnits} + 42×1500 exceeds 200000`,
      );
      assert.ok(
        withdrawProjected <= 200_000,
        `OwnerWithdraw CU ${productFp.withdraw.computeUnits} + 25×1500 exceeds 200000`,
      );
      console.warn(
        `\n[svm-stand] product fixed-price PASS open CU=${productFp.open.computeUnits} bytes=${productFp.open.bytes}` +
          ` withdraw CU=${productFp.withdraw.computeUnits} bytes=${productFp.withdraw.bytes}` +
          ` buy CU=${productFp.buy.computeUnits} bytes=${productFp.buy.bytes}` +
          ` second-buy CU=${productFp.secondBuy.computeUnits} bytes=${productFp.secondBuy.bytes}` +
          ` buyerDelta=${productFp.buy.buyerDelta}\n`,
      );

      assert.equal(asc.challengeClock.frozenBefore, 0n);
      assert.equal(
        asc.challengeClock.protectionAfterOpen,
        asc.challengeClock.protectionBefore,
      );
      assertWithinSec(
        asc.challengeClock.frozenAfterOpen,
        asc.challengeClock.protectionBefore - asc.challengeClock.tOpen,
        2n,
      );
      assert.equal(asc.challengeClock.frozenAfterWithdraw, 0n);
      assertWithinSec(
        asc.challengeClock.protectionAfterWithdraw,
        asc.challengeClock.tWithdraw + asc.challengeClock.frozenAfterOpen,
        2n,
      );
      assert.equal(asc.confirmSplit.phase, 2, "Closed");
      assert.equal(asc.confirmSplit.platformDelta, 26n);
      assert.equal(asc.confirmSplit.sellerDelta, 1034n);
      assert.equal(
        asc.confirmSplit.platformDelta +
          asc.confirmSplit.sellerDelta +
          asc.confirmSplit.agentDelta,
        asc.confirmSplit.gross,
      );
      assert.equal(asc.challengePath.notEligible, 28);
      assert.equal(asc.challengePath.buyerAsJudge, 26);
      assert.equal(asc.challengePath.noReversalBeforeUphold, 116);
      assert.equal(asc.challengePath.reversalPending, true);
      assert.equal(asc.challengePath.protectionAfterUphold, 0n);
      assert.equal(asc.challengePath.frozenAfterUphold, 0n);
      assertWithinSec(
        asc.challengePath.abandonmentAfterUphold,
        asc.challengePath.tUphold + asc.challengePath.abandonmentWindow,
        2n,
      );
      assert.equal(asc.challengePath.abandonmentWindow, 30n * 24n * 60n * 60n);
      assert.equal(asc.challengePath.completePhase, 3, "Returned");
      assert.equal(asc.challengePath.buyerGrossDelta, 1060n);
      assert.equal(asc.negatives.NotHoldBuyer, 114);
      assert.equal(asc.negatives.NotPassportHolder, 120);
      assert.equal(asc.negatives.AbandonmentNotReady, 117);
      assert.equal(asc.negatives.HoldNotReady, 113);
      assert.equal(asc.negatives.DisputeActive, 21);
      assert.equal(asc.negatives.NotActiveVerifier, 2);
      assert.equal(asc.negatives.SourceUnanswerable, 20);
      assert.equal(asc.negatives.CannotRouteBondToJudge, 30);
      assert.equal(asc.negatives.BidFromAgent, 107);
      assert.equal(asc.negatives.GrantNotPassportOwner, 79);
      assert.equal(asc.negatives.AuctionNotEnded, 111);
      assert.equal(asc.negatives.AuctionEnded, 110);
      assert.equal(asc.negatives.SettlementPending, 119);
      assert.equal(asc.negatives.WrongPlatformRecipient, 63);
      assert.equal(asc.negatives.ProtectionElapsed, 118);
      assert.equal(asc.negatives.ReversalPending, 115);
      assert.equal(asc.negatives.NoHold, 112);
      assert.equal(asc.negatives.NotDisputeOpener, 23);
      assert.equal(asc.negatives.SellerCannotResolveOwnDispute, 26);
      assert.equal(asc.negatives.NotActiveVerifierOpen, 2);
      assert.equal(asc.negatives.SourceUnanswerableOpen, 20);
      assert.equal(asc.splOutbidClaim.claimAmount, 1000n);
      assert.equal(asc.splOutbidClaim.withdrawnAmount, 1000n);
      assert.equal(asc.splOutbidClaim.claimClosed, true);
      assert.equal(asc.splOutbidClaim.claimAtaClosed, true);
      assert.ok(
        asc.splOutbidClaim.payerRentDelta >=
          asc.splOutbidClaim.claimRentExempt + asc.splOutbidClaim.claimAtaRentExempt,
        "payer funded claim PDA + claim ATA rent (plus fees)",
      );
      assert.ok(asc.splOutbidClaim.priorLamportsGain > 0n);
      assert.equal(asc.splReversal.escrowSplBeforeUphold, 1030n);
      assert.equal(asc.splReversal.bondNative, 100_000n);
      assert.equal(asc.splReversal.buyerSplAfterComplete, 1030n);
      assert.equal(asc.splReversal.escrowSplAfterComplete, 0n);
      assert.equal(asc.pause.openCode, 76);
      assert.equal(asc.pause.bidCode, 76);
      console.warn(
        `\n[svm-stand] ascending PASS open/bid/settle-rent/challenge-clock±2/confirm/uphold-reversal/negatives/spl-claim/pause\n`,
      );

      if (LIVE_EVM) {
        const evm = await probeHardhat("http://127.0.0.1:8545");
        if (!evm) {
          throw new Error(
            "KARGAIN_SVM_STAND_EVM=1 but Hardhat node not at 127.0.0.1:8545",
          );
        }
        console.warn(
          "[svm-stand] Hardhat reachable — dual EndpointV2Mock coverage: test/KarPassportBridgeGateway.test.ts",
        );
      }
    },
  );
});

async function probeHardhat(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_chainId",
        params: [],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function assertWithinSec(got: bigint, expected: bigint, tol = 2n) {
  const d = got > expected ? got - expected : expected - got;
  assert.ok(
    d <= tol,
    `expected ${expected} ±${tol}, got ${got} (delta ${d})`,
  );
}

function assertStandArtifactBindings(artifacts: StandArtifactBindings) {
  assert.ok(artifacts.gitHead.length >= 7, "gitHead must be recorded");
  assert.match(artifacts.gitHead, /^[0-9a-f]{7,40}$|^unknown$/, "gitHead shape");
  assert.ok(typeof artifacts.gitDirty === "boolean");
  assert.ok(artifacts.collectedAt.length > 10);
  const expectedLoad =
    process.env.KARGAIN_SVM_STAND_LOAD === "upgradeable" ? "upgradeable" : "preload";
  assert.equal(artifacts.loadMode, expectedLoad);

  for (const name of STAND_PRELOAD_PROGRAMS) {
    const entry = artifacts.programs[name];
    assert.ok(entry, `missing program artifact ${name}`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${name} sha256`);
    assert.ok(entry.bytes > 0, `${name} bytes`);
  }
  for (const spec of STAND_PRELOAD_FIXTURES) {
    const entry = artifacts.fixtures[spec.name];
    assert.ok(entry, `missing fixture artifact ${spec.name}`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${spec.name} sha256`);
    assert.ok(entry.bytes > 0, `${spec.name} bytes`);
  }
}

function logStandArtifacts(label: string, artifacts: StandArtifactBindings) {
  console.warn(
    `\n[svm-stand] artifacts ${label} git=${artifacts.gitHead.slice(0, 12)}` +
      ` dirty=${artifacts.gitDirty}` +
      ` kar_ascending=${artifacts.programs.kar_ascending.sha256.slice(0, 16)}…` +
      ` kar_fixed_price=${artifacts.programs.kar_fixed_price.sha256.slice(0, 16)}…\n`,
  );
}
