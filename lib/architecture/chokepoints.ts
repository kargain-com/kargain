/**
 * Architectural choke-points — sole owners + guarding tests.
 *
 * Canonical in-repo list. Enforcement idiom: docs/engineering/enforcement.md.
 * Meta-test: test/architectural-enforcement-meta.test.ts.
 *
 * A choke-point is a module (or small set) that owns one rule; consumers must
 * not re-implement or bypass it. Every entry names ≥1 guarding test that is
 * reachable from a targeted `test:*` gate (or the Hardhat runner for
 * hardhat-native suites).
 */

export type ArchitecturalChokepoint = {
  /** Stable id — do not reuse forms from other axes (e.g. Truth T1–T6). */
  id: string;
  /**
   * Owning module description. When {@link ownerFiles} is set, this is prose only
   * (no path-like tokens) — paths live solely in ownerFiles.
   */
  owner: string;
  /**
   * Optional: product files that define census primitives (S8-D0). Only mechanism
   * choke-points. Exclusion set for the census = union of all ownerFiles.
   */
  ownerFiles?: readonly string[];
  /** One-line rule the owner enforces. */
  rule: string;
  /** Guarding test files under `test/` (basename). */
  guardTests: readonly string[];
};

export const ARCHITECTURAL_CHOKEPOINTS: readonly ArchitecturalChokepoint[] = [
  {
    id: "tx-sync-writes",
    owner:
      "Post-truth write sync: React hook orchestrates; lifecycle modules hold barrier truth",
    ownerFiles: ["hooks/use-tx-sync.ts"],
    rule: "Post-truth invalidate + router.refresh only via syncReads / runTx; RunTxResult { ok, outcome | refusal } with typed guard_refused/write_refused (no message fields); TxWriteGuardPayload tagged write_availability|switch_chain (never shape probes); boolean context on the binding is banned (use result.ok); write-lifecycle guard throws TxWriteGuardRefusal never new Error(sentence); neutral write dispatch + barrier truth live in lib/web3 while the hook remains React orchestration only",
    guardTests: [
      "tx-sync-write-policy.test.ts",
      "evm-write-adapter-policy.test.ts",
      "s8-3-write-path.test.ts",
      "run-tx-boolean-context-policy.test.ts",
      "write-lifecycle-sentence-throw-policy.test.ts",
    ],
  },
  {
    id: "evm-write-adapter",
    owner: "Sole product door for wagmi writeContract and sendTransaction hooks",
    ownerFiles: ["lib/web3/evm-write-adapter.ts"],
    rule: "wagmi useWriteContract / useSendTransaction only inside the EVM write adapter",
    guardTests: ["evm-write-adapter-policy.test.ts"],
  },
  {
    id: "evm-tx-confirm",
    owner: "lib/web3/evm-tx-confirm.ts",
    rule: "Sole product EVM receipt-wait door via viem on config.getClient({ chainId }) (never wagmi's receipt action — it throws away reverted receipts); every wait passes EVM_TX_CONFIRM_TIMEOUT_MS (viem default; wagmi's timeout=0 disables the timer); confirmEvmTransaction returns EvmConfirmOutcome landed_ok|reverted{revertData Hex|null from getTransaction+call replay}|superseded|status_unknown — confirm stays ABI-agnostic; chrome names via decode-custom-error + REVERT_COPY; lifecycle throws EvmConfirmRefusal before indexer wait; deposit confirmations keep expectedTo divert and map only WaitForTransactionReceiptTimeoutError → timeout",
    guardTests: [
      "evm-tx-confirm-policy.test.ts",
      "evm-write-adapter-policy.test.ts",
      "storage-deposit-policy.test.ts",
    ],
  },
  {
    id: "svm-instruction-encoder",
    owner: "lib/svm/encode-instruction.ts · svm/crates/kargain-ix-wire",
    rule: "Commercial instruction data bytes only via encode-instruction; layout+goldens from Rust BorshSerialize (committed ix.manifest.json); append-only vs published-trunk baseline (not HEAD)",
    guardTests: [
      "svm-instruction-encoder-policy.test.ts",
      "ix-append-only-baseline-policy.test.ts",
    ],
  },
  {
    id: "ix-append-only-baseline",
    owner: "lib/architecture/ix-append-only-baseline.ts",
    rule: "Commercial ix-manifest append-only baseline = published trunk: Actions = push before / PR base.sha only (refuse baseline_ci_event_unresolved / baseline_is_head); local else merge-base HEAD origin/master; missing baseline or manifest refuses by name (never skip)",
    guardTests: ["ix-append-only-baseline-policy.test.ts"],
  },
  {
    id: "svm-pda-derivation",
    owner: "lib/svm/derive-pda.ts · svm/crates/kargain-ix-wire",
    rule: "Commercial SVM PDA: product entry deriveSvmPda = recipe id + COMMERCIAL_ACTIVE program only (31 recipes: 19 program-local + 12 shared-crate including kargain-consignment-base/passport_binding and kargain-encumbrance/answer with dynamic bytes seed_prefix + both intents); layout seam deriveSvmPdaLayout = synthetic-only golden/plant path; product scanner bans seam imports and ad-hoc passport-bind; async kit only",
    guardTests: ["svm-pda-derivation-policy.test.ts"],
  },
  {
    id: "svm-account-state-decode",
    owner: "lib/svm/decode-account-state.ts · svm/crates/kargain-ix-wire",
    rule: "Commercial SVM account-state decode (PassportState + StakeAccount + ChallengeAccount + full PassportConfig + EncumbranceAnswer + PassportBinding + CommerceConfig + AscendingConfig + ConsignmentRecord + MandateRecord + RecallRecord + AuctionTermsRecord + HoldRecord; census 13) only via decode-account-state; layout+goldens from Rust BorshSerialize (committed state.product.manifest.json; full program-owned census in state.manifest.json); length fields are goldenByteLength and modelledByteLength (retired accountSpace/payloadLen refuse by name); neither is a rent SPACE unless it equals a program SPACE; cursor decode; u128; vec_encumbrance_source; remainder_unmodelled terminal marker still supported for plants; exact layouts fully-consumed meaningful; product surfaces base58 via encodeSvmPubkeyBytes; encodePassportConfigAccount / encodePassportConfigWithSources sole PassportConfig reshape; no hand offsets; no chrome amounts from StakeAccount",
    guardTests: ["svm-account-state-decode-policy.test.ts"],
  },
  {
    id: "svm-account-load",
    owner: "svm/crates/kargain-account-load",
    rule: "ADR 0026: commercial SVM programs and the shared crates they link load, bind, and create state only through kargain-account-load; a decode, create, Core read, or token-account read outside that owner is red; every program-owned record is listed in state.manifest.json",
    guardTests: ["svm-account-load-policy.test.ts"],
  },
  {
    id: "svm-binding-table",
    owner: "svm/crates/kargain-binding-table",
    rule: "ADR 0026 §g: the binding-table crate reads its table from a file inside svm/; the always-on policy compares that file with the ADR section, tails included, in both directions",
    guardTests: ["svm-binding-table-policy.test.ts"],
  },
  {
    id: "svm-write-adapter",
    owner:
      "lib/web3/svm-write-adapter.ts · lib/web3/svm-sign-and-send-port.ts · lib/web3/svm-rpc.ts · lib/web3/commercial-active.ts · lib/web3/svm-write-owner-refusal.ts · lib/web3/tx-refusal.ts",
    rule: "SVM write: kit-assemble instruction + svmKargainProgramIds gate + svm-rpc blockhash + solana:signAndSendTransaction port only (no signTransaction, no product submitter); sibling sendSvmNativeTransfer for System Transfer (not through Kargain gate; System on sendSvmInstruction → unregistered_program); Wallet Standard signature bytes → base58 solely via walletStandardSignatureBase58 (kit decoder; empty → wallet_returned_no_signature; length≠64 → signature_not_64_bytes); Storage Solana deposit consumes the same owner — never a hand-rolled alphabet; port throw: isWalletRejection → wallet_rejected else wallet_send_failed+error (never messageText.includes); eleven product owners throw SvmWriteOwnerRefusal (never Error refused:); runTx maps via txRefusalFromWriteFnError",
    guardTests: [
      "svm-write-adapter-policy.test.ts",
      "svm-write-owner-refusal-policy.test.ts",
      "wallet-standard-signature-base58-policy.test.ts",
      "base58-handroll-policy.test.ts",
    ],
  },
  {
    id: "passport-holder",
    owner:
      "passport-holder + use-passport-holder + decode-core-asset (Unit O dual-VM holder fact)",
    rule: "Sole dual-VM passport holder fact (known/projection/pending/in_transit/absent/refused): EVM keyed ownerOf / SVM kar-passport/asset + Core AssetV1 owner via decode-core-asset; SVM account fetch returns {data,owner}; chain beats projection; listing-seller arm stays in isPassportHolder; chrome uses isSessionHolder / isPassportHolderFromFact; product ownerOf banned outside holder + Unit L builders + bridge delivery polls; mode-custody takes PassportHolder → held|not_held|unknown(unread)|refused(typed pda_failed+pdaCause|unresolved_namespace); EVM mode compare only via protocolAddressesEqual (no parallel toLowerCase); edit fails closed on unknown+refused",
    guardTests: [
      "passport-holder-policy.test.ts",
      "decode-core-asset-policy.test.ts",
      "passport-custody-lock-live-policy.test.ts",
    ],
  },
  {
    id: "passport-set-uri",
    owner:
      "lib/passport/set-passport-uri.ts · hooks/use-set-passport-uri.ts · lib/passport/prepare-passport-edit-write.ts · lib/svm/foreign-programs.ts · lib/svm/event-payload-decode.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM set passport URI: sole owner plans EVM setPassportURI / SVM SetPassportUri metas; edit panel admits via txWriteAvailability + TxWriteRefusal; EVM switch+SIWE via preparePassportEditWrite (SVM named none-required); panels call via useSetPassportUri + runTx; foreign program ids from Rust sibling manifest; tokenId↔bytes32 beside event-payload-decode",
    guardTests: ["set-passport-uri-policy.test.ts"],
  },
  {
    id: "passport-mint",
    owner:
      "lib/passport/mint-passport.ts · hooks/use-mint-passport.ts · components/passport/create-passport-wizard.tsx",
    rule: "Dual-VM Create mint: plan+send only (EVM mintPassport / SVM nine metas from PassportConfig.next_token_id + registry gateway freeze/config); send inside runTx; resolveMintRefusal classifies TxRefusal via typed guards only (guard_refused → write_guard_refused + txWriteGuardRefusalCopy; never send_failed / message text / isMintPassportCause); EVM landed_with_error → unmapped without inventing token ids; classifyMintLandedError maps InvalidSeeds+advanced next → mint_sequence_advanced; no executeMintPassport / captureSvmConfirm / plannedNextTokenIdOverride / text InvalidSeeds",
    guardTests: ["mint-passport-policy.test.ts"],
  },
  {
    id: "svm-tx-confirm",
    owner: "lib/web3/svm-tx-confirm.ts · lib/web3/svm-write-lifecycle.ts · hooks/use-tx-sync.ts",
    rule: "Product SVM confirm: per poll height(confirmed) then status; landed_ok/landed_with_error only at ≥ confirmed with observed slot; expired only when no status at all and that earlier height > lastValid; processed keeps polling (never expired); status_unknown on wall ceiling; failingProgram attribution; lifecycle throws SvmConfirmRefusal; runTx returns RunTxResult { ok:false; refusal } with guard_refused/write_refused (no message fields). Sibling createSvmFundingTxConfirmPort / createProductSvmFundingTxConfirmPort: same law with success only at finalized (storage deposit)",
    guardTests: ["s8-3-write-path.test.ts"],
  },
  {
    id: "svm-landed-error",
    owner: "lib/web3/svm-landed-error.ts · svm/stand/stand-tx-refusal.ts",
    rule: "Sole InstructionError reader (native InvalidSeeds/AAI/MRS + Custom named only via parseAttributedSvmLandedInstructionError when failingProgram ∈ svmKargainProgramIds(stack) / attributable set; bare Custom → custom_unattributed); failingProgramFromLogMessages from first Program failed line; stand requires attributed custom (never ordinal fallback); ban InvalidSeeds regex / .includes / JSON.stringify identity under product + stand",
    guardTests: [
      "svm-landed-error-policy.test.ts",
      "svm-kargain-program-ids-policy.test.ts",
    ],
  },
  {
    id: "wallet-rejection",
    owner: "lib/web3/wallet-rejection.ts",
    rule: "Sole typed wallet-rejection classifier (viem UserRejectedRequestError / EIP-1193 4001 / Wallet Standard rejection discriminants) + sole sentence (walletRejectionCopy); product roots must not message.includes User rejected/denied; cause tables must not define a second wallet_rejected string literal containing cancel outside wallet-rejection.ts",
    guardTests: ["wallet-rejection-policy.test.ts"],
  },
  {
    id: "passport-append-record",
    owner:
      "lib/passport/append-passport-record.ts · hooks/use-append-passport-record.ts · lib/passport/prepare-passport-record-write.ts · lib/svm/decode-account-state.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM AppendRecord: sole owner plans EVM appendRecord / SVM AppendRecord with fresh PassportState read → record PDA at recordCount; seven metas processor order; prep names EVM SIWE on evidence file vs SVM/paste none-required; panel migrates append+clarification only via txWriteAvailability + TxWriteRefusal; action-surface gates unchanged",
    guardTests: ["append-passport-record-policy.test.ts"],
  },
  {
    id: "passport-report-discrepancy",
    owner:
      "lib/passport/report-passport-discrepancy.ts · hooks/use-report-passport-discrepancy.ts · lib/passport/prepare-passport-record-write.ts · lib/svm/decode-account-state.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM ReportDiscrepancy: sole owner plans EVM reportDiscrepancy (three args) / SVM ReportDiscrepancy with fresh PassportState read → record PDA at recordCount; seven metas processor order with reporter signer + asset READONLY; no shared assembler with AppendRecord; panel migrates via txWriteAvailability + TxWriteRefusal; action-surface holder withhold unchanged",
    guardTests: ["report-passport-discrepancy-policy.test.ts"],
  },
  {
    id: "passport-append-attestation",
    owner:
      "lib/passport/append-passport-attestation.ts · hooks/use-append-passport-attestation.ts · lib/passport/prepare-passport-record-write.ts · lib/svm/decode-account-state.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM AppendAttestation: sole owner plans EVM appendAttestation (three args) / SVM AppendAttestation with fresh PassportState read → record PDA at recordCount + stake PDA derive-only; eight metas processor order; asset READONLY; no shared assembler with AppendRecord/ReportDiscrepancy; panel migrates via txWriteAvailability + TxWriteRefusal",
    guardTests: ["append-passport-attestation-policy.test.ts"],
  },
  {
    id: "passport-verify",
    owner:
      "lib/passport/verify-passport.ts · hooks/use-verify-passport.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM VerifyPassport: sole owner plans EVM verifyPassport (one arg) / SVM VerifyPassport with five metas (config, asset, state, stake, verifier) derive-only — no PassportState freshness, no stake-data decode; no shared assembler with record-writing owners; panel migrates verify via txWriteAvailability + TxWriteRefusal; challenge family (open/withdraw/judge/conclude) also migrated",
    guardTests: ["verify-passport-policy.test.ts"],
  },
  {
    id: "passport-open-challenge",
    owner:
      "lib/passport/open-challenge.ts · lib/passport/challenge-bond-disclosure.ts · hooks/use-open-challenge.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM OpenChallenge: sole owner plans EVM open+[tid]+value / SVM OpenChallenge seven metas derive-only (challenger=payer one wallet); bond disclosure answers amountSource/requiresAmountKnownBeforeSubmit/deliverySentence without VM identity; SVM amount readable via PassportConfig keyed decode (no named-unread); SVM delivery must not promise Claims; panel migrates open (withdraw/judge/conclude also migrated)",
    guardTests: ["open-challenge-policy.test.ts"],
  },
  {
    id: "passport-withdraw-challenge",
    owner:
      "lib/passport/withdraw-challenge.ts · lib/passport/challenge-bond-disclosure.ts · hooks/use-withdraw-challenge.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM WithdrawChallenge: sole owner plans EVM withdraw+[tid] (no value) / SVM WithdrawChallenge eight metas with fresh PassportState→record PDA at recordCount (challenger=payer); undeliverableBondOutcome claimPossible true+Claims copy on EVM / false on SVM; panel migrates withdraw via writeAvail+bondDisclosure.configured (challenge family complete)",
    guardTests: ["withdraw-challenge-policy.test.ts"],
  },
  {
    id: "passport-judge-challenge",
    owner:
      "lib/passport/judge-challenge.ts · hooks/use-judge-challenge.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM JudgeChallenge: sole owner plans EVM judge+[tid,outcome 0|1] (no value) / SVM JudgeChallenge nine metas with chain-resolved bond_recipient (Upheld→challenger decode, Rejected→forfeit decode — one arm); stake derive-only no decodeStakeAccount; unresolved recipient refuses by name; panel migrates judge via writeAvail+bondDisclosure.configured (challenge family complete)",
    guardTests: ["judge-challenge-policy.test.ts"],
  },
  {
    id: "passport-conclude-challenge",
    owner:
      "lib/passport/conclude-challenge.ts · hooks/use-conclude-challenge.ts · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM ConcludeChallenge: sole owner plans EVM conclude+[tid] (no value) / SVM ConcludeChallenge six metas with forfeit-only bond_recipient from PassportConfig decode; permissionless (payer READONLY_SIGNER only — no judge/stake); unresolved recipient refuses by name; panel migrates conclude via writeAvail+bondDisclosure.configured; legacy panel run helper deleted",
    guardTests: ["conclude-challenge-policy.test.ts"],
  },
  {
    id: "active-verifier-fact",
    owner:
      "lib/verifier/active-verifier-fact.ts · hooks/use-active-verifier-fact.ts · lib/svm/decode-account-state.ts",
    rule: "Dual-VM active-verifier admission fact: EVM isActiveVerifier read; SVM stake PDA keyed-read + StakeAccount.active only; tri-state active|inactive|unresolved mapped to boolean|undefined for action-surface/obligations; never collapse unresolved to false",
    guardTests: ["active-verifier-fact-policy.test.ts"],
  },
  {
    id: "kar-pro-set-verification-fee",
    owner:
      "lib/verifier/set-verification-fee.ts · lib/verifier/verification-fee-composition.ts · lib/verifier/verification-fee-surface.ts · hooks/use-set-verification-fee.ts · lib/kar-pro/kar-pro-hub-admit.ts",
    rule: "Dual-VM KarPro setVerificationFee: sole owner plans EVM setVerificationFee / SVM SetVerificationFee metas (config→stake→verifier); VM-named composition (EVM margin+gas; SVM margin-only); fee panel admits via txWriteAvailability + TxWriteRefusal; hub admits SVM fee island via admitKarProHub; SVM current fee named unread until U7; no staking/address write props",
    guardTests: ["set-verification-fee-policy.test.ts"],
  },
  {
    id: "surface-support",
    owner:
      "Sole capability × commercial-namespace support reader and write-availability composition",
    ownerFiles: [
      "lib/web3/surface-support.ts",
      "lib/web3/tx-write-availability.ts",
      "lib/web3/write-lifecycle.ts",
      "lib/web3/evm-write-lifecycle.ts",
    ],
    rule: "Sole reader for capability × commercial namespace support + wanted wallet family; class derived from SVM cell (never a second table); census fixture adds descriptive columns only; no parallel capability address registry; SurfaceSupportCause sentences sole in surfaceSupportCauseCopy; class-C family sentences sole in surfaceClassCCauseCopy (no re-inline in product); txWriteAvailabilityForCapability adapts admitSurface (census then session)",
    guardTests: ["surface-support-policy.test.ts"],
  },
  {
    id: "surface-admission",
    owner: "lib/web3/surface-admission.ts · components/shell/surface-admission-refusal.tsx",
    rule: "Sole census-then-session composer: SurfaceAdmissionRefusal union + surfaceAdmissionRefusalCopy sole sentences + SurfaceAdmissionRefusal chrome; admitSessionSurface fail-closed on wrong_family (named invariant); admitCreatePassport and txWriteAvailabilityForCapability adapt admitSurface; facts carry refusal unchanged; chrome gates via isSurfaceAdmissionAvailable — no refusal-status compares outside owner+component; disconnected sentence sole in disconnectedWalletCopy",
    guardTests: ["surface-admission-policy.test.ts"],
  },
  {
    id: "commerce-admission",
    owner: "Sole commerce adapter over mode presence then census-then-session admission",
    ownerFiles: [
      "lib/web3/commerce-admission.ts",
      "hooks/use-commerce-admission.ts",
    ],
    rule: "Sole commerce adapter over resolveCommerceMode then admitSurface; result is mode_absent(cause) | admission_refused(SurfaceAdmissionRefusal unchanged) | available; mode follows from the capability (auction capability cannot pair with fixed-price); available EVM packs mode contract address with session address and chain; chrome consumes packed helpers and commerceAdmissionRefusalCopy — no second admission owner, no hex presence gate",
    guardTests: ["commerce-admission-policy.test.ts"],
  },
  {
    id: "create-passport-surface",
    owner:
      "lib/passport/create-passport-surface.ts · components/passport/create-passport-wizard.tsx",
    rule: "admitCreatePassport returns SurfaceAdmission from admitSurface for either commercial family (create_passport dualVmOwner); wizard consumes owners + mint-passport — no inlined sentences, no requireEvmSession-first gate, no VM fork in the page",
    guardTests: ["create-passport-surface-policy.test.ts"],
  },
  {
    id: "svm-write-census",
    owner: "test/svm-write-census-policy.test.ts",
    rule: "Sole enumerated set of product write-site files under app|components|hooks (excludes use-tx-sync); human action matrix is local research annex only and never imported by tests",
    guardTests: ["svm-write-census-policy.test.ts"],
  },
  {
    id: "commerce-mode",
    owner: "lib/commerce/mode.ts",
    rule: "Sole namespace-keyed commerce mode presence: resolveCommerceMode → configured(ProtocolOwner)|absent(unresolved_namespace|mode_not_on_namespace|mode_address_unusable); unresolved_namespace carries no namespace field (never NaN/-1/empty invent); commerceModeAbsentCopy exhaustive non-empty; unresolved_namespace sentence delegates to commercial-active unresolvedNamespaceCopy (no re-inline); hasCommerceMode/Addresses derived from resolve; the mode address is read from the registry stack here and nowhere else (a property, element or destructure read of fixedPriceConsignment / ascendingConsignment outside this module and the registry is red); commerceModeEvmAddress is the EVM hex view and never a presence gate; surfaces must not treat hex undefined as mode absence",
    guardTests: [
      "commerce-mode-resolution-policy.test.ts",
      "n2-registry-address-policy.test.ts",
    ],
  },
  {
    id: "commerce-open-fixed-price",
    owner:
      "lib/commerce/open-fixed-price-consignment.ts · hooks/use-open-fixed-price-consignment.ts · components/marketplace/listing-edit-client.tsx · components/passport/passport-sell-panel.tsx · components/shell/tx-write-refusal.tsx",
    rule: "Dual-VM FixedPrice OpenDirect: sole owner plans EVM openDirect four-arg / SVM OpenDirect encode+PDAs+sendSvmInstruction; native Asset only on SVM (fiat/SPL refuse by name); PassportConfig sources read once; one T-may answer per registered source in registry order from may-answer-accounts; listing-edit is the write site (sell-panel navigates); both admit via txWriteAvailability + TxWriteRefusal; settlement note stays EVM-only",
    guardTests: ["open-fixed-price-consignment-policy.test.ts"],
  },
  {
    id: "commerce-fixed-price-buy",
    owner:
      "lib/commerce/fixed-price-buy.ts · hooks/use-fixed-price-buy.ts · components/marketplace/listing-buy-panel.tsx",
    rule: "Dual-VM FixedPrice buy: sole owner plans EVM buy(uint256) / SVM BuyWithLimit encode+PDAs+sendSvmInstruction; spending limit is the on-screen amount; re-read lot/config/answers before the wallet; native SOL only this unit",
    guardTests: ["fixed-price-buy-policy.test.ts"],
  },
  {
    id: "commerce-fixed-price-owner-withdraw",
    owner:
      "lib/commerce/fixed-price-owner-withdraw.ts · hooks/use-fixed-price-owner-withdraw.ts · components/marketplace/listing-edit-client.tsx",
    rule: "Dual-VM FixedPrice owner-withdraw: sole owner plans EVM ownerWithdraw(uint256) / SVM OwnerWithdraw encode+PDAs+sendSvmInstruction; answer rent to the recorded funder; manage page admits via fixed_price_owner_withdraw",
    guardTests: ["fixed-price-owner-withdraw-policy.test.ts"],
  },
  {
    id: "profile-subject",
    owner:
      "lib/profile/resolve-profile-subject.ts · lib/profile/profile-section-support.ts",
    rule: "Profile handle → resolveProfileSubject (mintProtocolOwner across commercial namespaces); notFound only when absent; unserved sections refuse product_owner_owed via surfaceSupportCauseCopy; guest EVM chain from subject namespaces only (never invent hub); no getAddress parse in the profile route; session My profile / Profile tab href → profileHrefForAccount (never requireEvmSession / evm.ok gate); SPEC II.4.1 — deployer/upgradeAuthority EOAs are subjects; stack-identity denylist = programs/modes/tokens/feeds/endpoints only; EVM TimelockController via isProtocolAddress",
    guardTests: ["profile-subject-policy.test.ts"],
  },
  {
    id: "commerce-browse-source",
    owner: "lib/commerce/browse-source.ts",
    rule: "Sole admit for catalog browse namespace: unscoped|available(EIP-155 indexed consignment)|refused(no_indexed_commerce|unresolved_namespace); sentence for no_indexed_commerce owned here; marketplace + auctions honour chainId or refuse — never void discard, never foreign-network rows, never empty-grid copy for source absence",
    guardTests: ["commerce-browse-source-policy.test.ts"],
  },
  {
    id: "policy-suite-scanned-tree-mutation",
    owner: "test/policy-suite-scanned-tree-mutation-policy.test.ts",
    rule: "Policy suites must not writeFileSync/mkdirSync/rmSync/… into live scanned roots (app|components|hooks|lib|src|scripts); plants use in-memory or mkdtemp outside the repository",
    guardTests: ["policy-suite-scanned-tree-mutation-policy.test.ts"],
  },
  {
    id: "ponder-tagged-read",
    owner: "lib/web3/ponder-tagged-read.ts",
    rule: "Mutable Ponder projections read only through tagged use cache (T3)",
    guardTests: ["ponder-fetch-policy.test.ts", "ponder-fetch.test.ts"],
  },
  {
    id: "ponder-route-catalog",
    owner: "lib/web3/ponder-endpoints.ts · lib/web3/ponder-client.ts",
    rule: "Product Ponder HTTP URLs/parse only via typed catalog/client",
    guardTests: ["ponder-contract-route-policy.test.ts"],
  },
  {
    id: "ponder-http-freshness",
    owner: "src/lib/ponder-http-freshness.ts · src/lib/ponder-http-cache-middleware.ts",
    rule: "Every Hono GET has exactly one freshness class (indexer→edge)",
    guardTests: ["ponder-http-freshness-policy.test.ts"],
  },
  {
    id: "indexer-query-keys",
    owner: "lib/web3/indexer-query-keys.ts · app/actions/revalidate-indexer-cache.ts",
    rule: "RQ prefixes + updateTag cover the same INDEXER_QUERY_KEY_PREFIXES set",
    guardTests: ["indexer-query-key-coverage.test.ts"],
  },
  {
    id: "keyed-multicall",
    owner:
      "Sole keyed batch read door (EVM useReadContracts + SVM getMultipleAccounts sibling)",
    ownerFiles: ["lib/web3/keyed-multicall.ts"],
    rule: "useReadContracts + async SVM batch sibling only inside keyed-multicall; SVM arm = TanStack useQuery keyed by sorted unique accounts (shared cache, honors enabled/staleTime); product default = createProductSvmKeyedAccountSource (svm-rpc getMultipleAccounts); explicit null → unresolved_namespace; refuse mixed EVM/SVM batches by name; KeyedEntry = success | pending | refused(KeyedReadCause) — wait and refusal never share a value or Error.message; passport-detail-view mounts PassportCommerce once",
    guardTests: [
      "keyed-multicall-policy.test.ts",
      "s8-3-write-path.test.ts",
      "svm-keyed-read-policy.test.ts",
      "keyed-entry-status-policy.test.ts",
    ],
  },
  {
    id: "passport-approval",
    owner: "hooks/use-passport-approval.ts",
    rule: "ERC-721 passport approve for any spender has one owner",
    guardTests: ["passport-approval-policy.test.ts"],
  },
  {
    id: "server-actions-export",
    owner: "app/actions/* (async only) · lib/ for parse/types",
    rule: "use server modules export only async Server Actions",
    guardTests: ["server-actions-export-policy.test.ts"],
  },
  {
    id: "provider-scope",
    owner: "lib/providers/provider-scope.ts",
    rule: "Identity providers mount only under (identity); public has no badges",
    guardTests: ["provider-scope-policy.test.ts"],
  },
  {
    id: "media-reference",
    owner:
      "lib/storage/media-reference.ts · lib/storage/ar-gateway.ts · lib/storage/storage-service-rows.ts",
    rule: "Stored media strings parse once into MediaReference (Arweave item or named absence); ordered read gateways come only from the storage row for the record namespace — no env override",
    guardTests: ["media-reference.test.ts", "ar-gateway.test.ts"],
  },
  {
    id: "media-link",
    owner: "lib/storage/media-link.ts · components/media/media-link.tsx",
    rule: "Sole evidence / metadata-document link owner: browser probe of first answering row gateway within a per-attempt timeout, else unavailable text — never invent a gateway URL; no server action / open fetch endpoint",
    guardTests: ["media-link.test.ts"],
  },
  {
    id: "content-image",
    owner: "components/media/content-image.tsx · lib/storage/content-image-state.ts · lib/storage/next-image-config.ts",
    rule: "Content photos render only through ContentImage; ordered gateway fallback on load error; Media unavailable for absences and all-fail; next/image hosts from storage rows only",
    guardTests: ["content-image-policy.test.ts", "content-image-state.test.ts"],
  },
  {
    id: "personal-sign-identity",
    owner: "lib/web3/wallet-account.ts",
    rule: "supportsPersonalSignIdentity is the sole personal-sign identity predicate",
    guardTests: ["personal-sign-identity-policy.test.ts"],
  },
  {
    id: "nostr-query-sync-writes",
    owner: "lib/nostr/app-event-store.ts · favorites · profile · notification-state",
    rule: "LWW/RMW writers do not use querySync; coverage owns publish allowlist",
    guardTests: ["nostr-query-sync-write-policy.test.ts"],
  },
  {
    id: "messaging-storage",
    owner: "lib/messaging/adapters/cache-adapter.ts",
    rule: "Browser storage under messaging namespace has one owner",
    guardTests: ["messaging-invariant-storage.test.ts"],
  },
  {
    id: "messaging-session-contract",
    owner: "lib/messaging/machine.ts · snapshot-ui.ts · session-registry.ts",
    rule: "Session lifecycle, mint, consent, delivery invariants I1–I20",
    guardTests: [
      "messaging-invariant-sdk-load.test.ts",
      "messaging-invariant-mint.test.ts",
      "messaging-invariant-lifecycle.test.ts",
      "messaging-invariant-session.test.ts",
      "messaging-invariant-delivery.test.ts",
      "messaging-invariant-consent.test.ts",
      "messaging-export-policy.test.ts",
    ],
  },
  {
    id: "passport-browse-indexes",
    owner: "src/lib/passport-browse-index-contract.ts · ponder.schema.ts",
    rule: "Passport indexes ↔ browse predicates are bidirectional",
    guardTests: ["passport-browse-index-policy.test.ts"],
  },
  {
    id: "marketplace-browse-filters",
    owner:
      "lib/marketplace/consignment-browse-filters.ts · src/lib/ponder-consignment-browse.ts · components/marketplace/filter-combobox.tsx · lib/commerce/listing-price-display.ts",
    rule:
      "Browse filters apply: chrome commits URL state; keys ⊆ catalog ⊆ handler; price/sort USD ≡ Asking facts",
    guardTests: ["marketplace-browse-filter-invariant.test.ts"],
  },
  {
    id: "challenges-browse-filters",
    owner:
      "lib/challenge/browse-filters.ts · app/actions/commerce-challenges.ts · src/api/commerce-routes.ts · components/challenges/challenges-client.tsx",
    rule:
      "Challenges chrome chips → one query owner; unresolved ≡ isChallengeUnresolved; totals share SQL predicates; no client re-filter",
    guardTests: ["challenges-browse-filter-invariant.test.ts"],
  },
  {
    id: "custom-error-coverage",
    owner: "contracts ABIs · Hardhat suites · lib/marketplace/tx-error-message.ts · svm/crates/kargain-errors",
    rule: "Declared custom errors have revertsWith; Rust KargainError names mirror Solidity (SVM-only allowlist); UI names money-path outcomes via ABI decode + typed refusals only — never resolveRevertCopy / err.message / unattributed SVM ordinal-from-text",
    guardTests: [
      "error-coverage-policy.test.ts",
      "error-name-truth-policy.test.ts",
      "tx-error-message-coverage.test.ts",
      "write-error-message-policy.test.ts",
    ],
  },
  {
    id: "tx-error-message",
    owner:
      "lib/marketplace/tx-error-message.ts · lib/web3/write-confirm-copy.ts (writeConfirmFailedCopy)",
    rule: "Sole write UI sentence owner: typed refusals + production ABI decode only; ban raw Error.message / resolveRevertCopy / decodeSvmProgramError; generic = writeConfirmFailedCopy",
    guardTests: [
      "write-error-message-policy.test.ts",
      "tx-error-message-coverage.test.ts",
    ],
  },
  {
    id: "eip170-contract-size",
    owner: "contracts/* (production)",
    rule: "Production contracts stay under EIP-170 24_576 bytes",
    guardTests: ["contract-size.test.ts"],
  },
  {
    id: "kar-pro-metadata-upload",
    owner: "lib/kar-pro/upload-kar-pro-metadata.ts",
    rule: "Pure KarPro metadata must not import Turbo HTTP or deposit owners; upload owns the job",
    guardTests: ["kar-pro-metadata-upload-policy.test.ts"],
  },
  {
    id: "smoke-bridge-mainnet-gate",
    owner: "scripts/smoke-bridge (assertSmokeBridgeAllowed)",
    rule: "Smoke bridge refuses commercial mainnet chain ids",
    guardTests: ["smoke-bridge-policy.test.ts"],
  },
  {
    id: "photo-drop-zone",
    owner: "components/ui/photo-drop-zone (layout contract)",
    rule: "Empty Photos section must not cram Label+Button on one line",
    guardTests: ["photo-drop-zone-policy.test.ts"],
  },
  {
    id: "peer-identity-kar-pro",
    owner: "hooks/use-peer-identity.ts · lib/kar-pro/membership-roster.ts",
    rule: "KarPro anyActive has one owner; no address-OR loops; karProAlreadyActiveElsewhere is a named Result (none | elsewhere with named labels + unresolvedCount); elsewhere sentence never collapses unresolved into empty string",
    guardTests: ["peer-identity-policy.test.ts", "kar-pro-membership-roster.test.ts"],
  },
  {
    id: "live-policy-subscription",
    owner: "lib/nostr/live-policy-subscription.ts",
    rule: "Latest-per-author-per-d live subscribe merge/teardown owned here",
    guardTests: ["live-policy-subscription.test.ts"],
  },
  {
    id: "commercial-stack-registry",
    owner: "lib/web3/commercial-active.ts · lib/web3/kargain-namespace.ts",
    rule: "Sole commercial-network set; Eip155ChainId via sole constructors evmChainOf + resolveEvmChain (deleted: CommercialChainId, KargainChainId, eip155Of, wagmiChainId, eip155WagmiChainId); isCommercialEip155Id ≠ isCommercialNamespace (boolean, not a brand predicate); registryDisjointnessViolations; injectable vm-filtered enumerators; unresolved-namespace chrome sentence sole in unresolvedNamespaceCopy (no re-inline in product); SvmKargainProgramIds + SVM_KARGAIN_PROGRAM_FIELDS (satisfies Record<keyof, true>) + svmKargainProgramIds(stack) sole Kargain program-id owner (no hand-list in landed-error). Address doors and ingress owners remain on number until N2/N3",
    guardTests: [
      "network-class-policy.test.ts",
      "commercial-enumerators-policy.test.ts",
      "commercial-active.test.ts",
      "commercial-active-svm-shape.test.ts",
      "svm-kargain-program-ids-policy.test.ts",
      "eip155-chain-door-policy.test.ts",
    ],
  },
  {
    id: "eip155-chain-doors",
    owner:
      "lib/web3/supported-chains.ts · lib/web3/public-client.ts · lib/web3/bridge/bridge-read-client.ts",
    rule: "Branded Eip155ChainId doors only: getViemChain / rpcUrlForChain / getPublicClient / getBridgeReadClient; private writeUnionChainId + rpcUrlForWriteUnionChain; two-way write-union ≡ EVM COMMERCIAL_ACTIVE rows (eip155-chain-door-policy; planted hardhat red); Result wagmi door evmWagmiChain (namespace → soft + eip155 for ActiveAccount.switchChain) and wagmiChainOfStack (EVM stack); AST ban: ThrowStatement under resolveEvmChain/evmWagmiChain !ok (not TxWriteGuardRefusal after switchAvail); ActiveAccount.switchChain takes Eip155ChainId only (WriteUnion collapses to number under viem — cannot invent-ban alone); call sites resolve via evmWagmiChain and must not call on !ok (never silent success); Vincent registry via requireEvmCommercialActive→evmChainOf; eleven soft-door sites bind named chrome seams (n1-site-seam-binding-policy); callers: chrome soft-disable on !ok, write owners refuse by name, EVM-by-construction uses evmChainOf / wagmiChainOfStack only; brand cast to Eip155ChainId banned outside commercial-active.ts; address doors take the brand (registry-address)",
    guardTests: [
      "eip155-chain-door-policy.test.ts",
      "n1-corrective-behaviour.test.ts",
      "n1-site-seam-binding-policy.test.ts",
      "enable-local-chain-removed-policy.test.ts",
    ],
  },
  {
    id: "registry-address-doors",
    owner:
      "lib/web3/deployment-addresses.ts · lib/web3/commercial-active.ts · lib/web3/local-chain.ts",
    rule: "The commercial registry is the only runtime address source: no environment path to a contract address; typed doors (karPassportAddress / karProPassAddress / karProStakingAddress / usdcAddress / chainlinkNativeUsdFeed / kargainTimelockAddress / bridgeGatewayAddress / bridgeTokenAddress) take Eip155ChainId and return 0x…; chainlinkEurUsdFeed returns ok|not_configured; chain-id literal exports are deleted, sepolia-addresses derives its ids from the registry rows and holds no chain-id literal, LOCALHOST_CHAIN_ID has one owner; the historical per-network lists live on the registry rows",
    guardTests: [
      "n2-registry-address-policy.test.ts",
      "deployment-addresses.test.ts",
    ],
  },
  {
    id: "protocol-address-owner",
    owner: "lib/web3/commercial-active.ts",
    rule: "Sole enumerator of Kargain-owned protocol addresses: evmProtocolAddresses (programs, token, feeds, gateway, timelock, modes, endpoint, historical list) with svmProtocolAddresses and commercialProtocolAddresses beside it; deployer, upgrade authority and fee / forfeit sinks stay subjects (SPEC II.4.1); isProtocolAddress / isMessageablePeer take Eip155ChainId; a second function reading the same stack fields as a set is red",
    guardTests: [
      "n2-registry-address-policy.test.ts",
      "wallet-account.test.ts",
      "profile-subject-policy.test.ts",
    ],
  },
  {
    id: "on-chain-bytecode-identity",
    owner: "scripts/lib/on-chain-bytecode-identity.ts",
    rule: "Sole eth_getCode vs immutable-filled artifact body compare; verify:bytecode-identity",
    guardTests: ["on-chain-bytecode-identity.test.ts"],
  },
  {
    id: "deployments-directory",
    owner:
      "scripts/lib/load-deployment.ts · scripts/lib/deployment-build-info.ts · scripts/lib/assert-deploy-evidence.ts · scripts/lib/assert-commercial-active-manifest.ts · scripts/lib/verify-from-deploy-evidence.ts · scripts/lib/etherscan-api.ts",
    rule: "Sole deployments/ path via deploymentsDirectory (+ KARGAIN_DEPLOYMENTS_DIR); build-info bound as {chainId}.build-info.json; verify:deploy-evidence refuses missing/drifted digests; COMMERCIAL_ACTIVE ≡ local manifest fail-closed (absence red); nuclear explorer verify submits standard-json from stored evidence (not Hardhat verify); tests must not rename/unlink repo manifests",
    guardTests: [
      "deployments-mutation-policy.test.ts",
      "deployment-build-info.test.ts",
      "assert-deploy-evidence.test.ts",
      "commercial-active-manifest-policy.test.ts",
      "verify-from-deploy-evidence.test.ts",
    ],
  },
  {
    id: "svm-upgrade-authority-evidence",
    owner: "scripts/lib/assert-svm-upgrade-authority.ts",
    rule: "Sole live svm-{eid} programs.*.upgradeAuthority ↔ on-chain ProgramData Authority; verify:svm-authority; no plannedFinalUpgradeAuthority knob",
    guardTests: [
      "assert-svm-upgrade-authority.test.ts",
      "svm-upgrade-authority-policy.test.ts",
    ],
  },
  {
    id: "svm-binary-identity",
    owner: "scripts/lib/assert-svm-binary-identity.ts",
    rule: "Sole evidence soSha256 ↔ ProgramData leading ELF + empty padding; verify:svm-binary-identity; modes/source absence refuses by name; sibling of svm-upgrade-authority-evidence",
    guardTests: [
      "assert-svm-binary-identity.test.ts",
      "svm-binary-identity-policy.test.ts",
    ],
  },
  {
    id: "declared-weights",
    owner: "lib/web3/declared-weights.ts",
    rule: "SPEC §13.10 wei literals (stake/bonds) live only in declared-weights",
    guardTests: ["network-class-policy.test.ts"],
  },
  {
    id: "declared-uri-ceiling",
    owner:
      "lib/web3/declared-uri-ceiling.ts · contracts/lib/PassportUriCeiling.sol · svm/crates/kargain-errors",
    rule: "SPEC §I.13 passport URI ceiling bytes — one literal, three language mirrors",
    guardTests: ["declared-uri-ceiling-policy.test.ts"],
  },
  {
    id: "protocol-address-compare",
    owner: "lib/web3/protocol-address.ts",
    rule: "Protocol address normalize/compare by namespace; ProtocolOwner brand minted only via mintProtocolOwner (namespace) or mintEvmProtocolOwner (EVM-known surface, no namespace invent) — not assignable to 0x without isEvmHexAddress; no dual toLowerCase match",
    guardTests: [
      "network-class-policy.test.ts",
      "protocol-owner-policy.test.ts",
    ],
  },
  {
    id: "explorer-origin",
    owner: "lib/web3/explorer-origin.ts",
    rule: "Sole mintExplorerOrigin for commercial explorer bases; empty refused at registry ingress",
    guardTests: ["s8-1-consumer-wiring-policy.test.ts", "network-data-layer.test.ts"],
  },
  {
    id: "commercial-native-unit",
    owner: "lib/web3/commercial-native-unit.ts",
    rule: "Sole mintCommercialNativeUnit for stack nativeUnit; invalid symbol/decimals refused at ingress",
    guardTests: ["s8-1-consumer-wiring-policy.test.ts", "network-data-layer.test.ts"],
  },
  {
    id: "native-amount",
    owner: "lib/web3/native-amount.ts",
    rule: "Sole product parse/format of commercial native amounts; unit from CommercialNativeUnit; wallet-family ether helpers and literal eighteen confined here",
    guardTests: ["native-amount-policy.test.ts", "native-amount.test.ts"],
  },
  {
    id: "storage-upload-plan",
    owner: "lib/storage/storage-upload-plan.ts · lib/storage/storage-service-rows.ts · lib/passport/upload-passport-metadata.ts",
    rule: "Sole Turbo storage plan keyed by commercial namespace; service and namespace rows own URLs, tokens, gateways and pinned deposit addresses; product upload resolves stack via commercialNamespaceOf then planStorageUpload; no wizard VM fork",
    guardTests: [
      "storage-upload-plan.test.ts",
      "storage-upload-session.test.ts",
      "native-amount-policy.test.ts",
    ],
  },
  {
    id: "storage-deposit",
    owner:
      "lib/storage/storage-deposit.ts · lib/storage/storage-deposit-record.ts · lib/storage/storage-upload.ts · hooks/use-storage-deposit-ports.ts · lib/web3/evm-tx-confirm.ts · lib/web3/svm-write-adapter.ts · lib/svm/encode-system-transfer.ts · lib/web3/svm-tx-confirm.ts",
    rule: "Sole Turbo storage deposit owner: Web Lock; intent before send; v2 key service|vm:payer; three-state reader; finalized-only negatives; submit credited/failed clear, pending keeps; balance never clears; net-rate forward quote; pinned deposit target check; never SDK fund(); no x-paid-by",
    guardTests: [
      "storage-deposit-policy.test.ts",
      "passport-upload.test.ts",
      "svm-write-adapter-policy.test.ts",
    ],
  },
  {
    id: "turbo-transport",
    owner: "lib/storage/turbo-http.ts",
    rule: "Sole HTTP client for the eight Turbo payment/upload endpoints; owns request timeout policy (every call bounded; POST scales with bytes; timeout → unavailable detail timeout); typed unions; never throws on HTTP status; no @ardrive/turbo-sdk; `/tx/{token}` and `/tx/{id}/status` are Turbo API paths (not commercial explorers) and are allowlisted in network-explorer-owner-policy for that reason",
    guardTests: [
      "turbo-http.test.ts",
      "solana-web3-app-graph-policy.test.ts",
      "network-explorer-owner-policy.test.ts",
    ],
  },
  {
    id: "metadata-document-read",
    owner: "lib/storage/read-metadata-document.ts",
    rule: "Sole read of metadata documents from ar:// through the storage gateway; 5 s whole-read limit and 64 KiB streamed body cap; non-ar:// causes no request",
    guardTests: [
      "metadata-document-read-policy.test.ts",
      "metadata-document-read.test.ts",
    ],
  },
  {
    id: "metadata-capture",
    owner:
      "lib/metadata-capture/run-pass.ts · lib/metadata-capture/ · metadata-capture/",
    rule: "Sole writer of kargain_metadata; ANS-104 proof (types 3/4) before one insert; fields from parseMetadataJson/parseKarProMetadataJson only; in-memory backoff; pending URIs from every ADR 0016 owned writer schema and SVM projection; storage-row gateways only; Compose metadata-capture shares the svm-ingest image; /live+/ready only; same 64 KiB ceiling as metadata-document-read",
    guardTests: [
      "metadata-capture-port.test.ts",
      "metadata-capture-uri-became-current.test.ts",
      "metadata-capture-fixtures.test.ts",
      "metadata-document-read-policy.test.ts",
    ],
  },
  {
    id: "uri-became-current",
    owner: "lib/metadata/uri-became-current.ts",
    rule: "passport.lastMetadataChangeAt and verifier.lastMetadataChangeAt only via uriBecameCurrentAt (ADR 0021 §b); trust-fields never stamp the column; burn/leave/join do not touch it",
    guardTests: [
      "uri-became-current-owner-policy.test.ts",
      "ponder-uri-became-current-port.test.ts",
    ],
  },

  {
    id: "product-policy-scan",
    owner: "test/policy-scan-helpers.ts",
    rule: "Sole product ownership-policy walk and static import reachability helper; policies supply predicate + owners only",
    guardTests: [
      "product-policy-scan-policy.test.ts",
      "network-explorer-owner-policy.test.ts",
      "network-vm-component-policy.test.ts",
      "passport-presence-owner-policy.test.ts",
      "s8-1-consumer-wiring-policy.test.ts",
      "active-account-owner-policy.test.ts",
      "solana-web3-app-graph-policy.test.ts",
      "turbo-http.test.ts",
      "svm-wallet-adapter-policy.test.ts",
      "native-amount-policy.test.ts",
      "commercial-active-hub-literal-policy.test.ts",
    ],
  },
  {
    id: "policy-content-search",
    owner: "test/policy-content-search.ts",
    rule: "Sole content-search door for policy suites; never shell out to host rg (absent on GitHub Actions)",
    guardTests: ["policy-content-search-policy.test.ts"],
  },
  {
    id: "active-account",
    owner:
      "Sole who-is-connected entry and EVM session predicates; one ActiveAccountProvider per app; wagmi account hooks only in the EVM adapter",
    ownerFiles: [
      "lib/web3/active-account.ts",
      "lib/web3/active-account-provider.tsx",
      "hooks/use-active-account.ts",
      "lib/web3/evm-account-adapter.ts",
    ],
    rule: "One ActiveAccountProvider computes the session (adapters + discovery once); useActiveAccount reads context only; EVM facts via requireEvmSession / commercialNamespaceOf / switch availability (named causes); wagmi account hooks only in evm-account-adapter; observed family conflict + standard:events via pure decisions; no invented SVM namespace; no EVM-field undefined forks outside owners; SVM restore sole owner lib/web3/svm-account-session.tsx (+ preference/connect helpers) — silent connect + wallet-name preference only, never invent address from storage",
    guardTests: [
      "active-account-owner-policy.test.ts",
      "active-account-session-policy.test.ts",
      "active-account.test.ts",
      "svm-session-preference.test.ts",
      "svm-wallet-adapter-policy.test.ts",
      "solana-web3-app-graph-policy.test.ts",
      "s8-5-named-unavailability-policy.test.ts",
    ],
  },
  {
    id: "network-explorer",
    owner: "lib/web3/network-explorer.ts",
    rule: "Sole commercial explorer address/tx URL owner; no viem explorer map or hub invent in product",
    guardTests: [
      "network-explorer-owner-policy.test.ts",
      "network-data-layer.test.ts",
      "passport-instrument-readouts-policy.test.ts",
      "s8-1-consumer-wiring-policy.test.ts",
    ],
  },
  {
    id: "network-vm-components",
    owner: "lib/web3/* network-class entry points",
    rule: "Product tree must not branch on commercial VM discriminant except allowlisted lib owners",
    guardTests: ["network-vm-component-policy.test.ts"],
  },
  {
    id: "chain-selector-state",
    owner: "lib/web3/chain-selector-state.ts · lib/web3/wallet-standard-chain.ts",
    rule: "Sole commercial display-label owner: commercialNetworkLabel Result (ok label | unresolved_namespace | evm_chain_unnamed | svm_chain_unresolved); cause copy never nested in another sentence; no commercialNetworkChromeLabel / shortChainName / Unknown network; WalletStandardChain brand over solana:devnet|mainnet only; svm label switch exhaustive without casts; picker registered-only; symmetric wrong_vm; EVM-only switch targets; no hub invent",
    guardTests: [
      "chain-selector-state.test.ts",
      "commercial-network-label-policy.test.ts",
      "active-account.test.ts",
      "s8-5-named-unavailability-policy.test.ts",
      "commercial-active-hub-literal-policy.test.ts",
    ],
  },
  {
    id: "commercial-active-hub-literal",
    owner: "lib/web3/commercial-active.ts (registry) · parent-injected nativeUnit",
    rule: "app|components|hooks must not invent a commercial namespace: no COMMERCIAL_ACTIVE[<literal>], no ??/|| commercial id fallback (registry-derived), no indexerQueryKey/openableTermsQueryKey namespace via ??/|| 0",
    guardTests: ["commercial-active-hub-literal-policy.test.ts"],
  },
  {
    id: "bridge-route-resolver",
    owner: "lib/web3/bridge/bridge-config.ts",
    rule: "resolveBridgeRoute owns hub/spoke hops; admitBridgeCrossingRoute + bridgeCrossingRouteCauseCopy own star membership (no_crossing_route); EID_BY_CHAIN stays hub+spoke only; no second counterpart map or re-inlined route sentence under lib/hooks/components",
    guardTests: ["bridge-route-policy.test.ts"],
  },
  {
    id: "layerzero-eid-namespace",
    owner: "lib/web3/commercial-eid-namespace.ts",
    rule: "LayerZero EID → commercial namespace only via commercialNamespaceFromLayerZeroEid; unknown EID fails closed",
    guardTests: ["kargain-namespace-eid.test.ts"],
  },
  {
    id: "bridge-crossing-stream",
    owner:
      "src/bridge-handlers.ts · src/lib/ponder-bridge-crossings.ts · lib/bridge/crossing-stream.ts",
    rule: "Append-only bridge_crossing rows written only by gateway handlers + correlation owner; no HTTP consumer in S7b",
    guardTests: [
      "ponder-bridge-crossings.test.ts",
      "ponder-gateway-index-policy.test.ts",
      "ponder-bridge-crossing-surface-policy.test.ts",
    ],
  },
  {
    id: "svm-money-model",
    owner:
      "svm/crates/kargain-claimable-payouts · svm/crates/kargain-bonded-challenge · svm/crates/kargain-agented-split",
    rule: "SPL claim PDAs + per-subject bond PDAs; no push_ok/transfer_ok; no global pending maps; S32 split one Rust owner; SPEC verification challenge bond names EVM msg.value vs SVM dispute_deposit→challenge PDA with no native-push→claim fallback (D-01)",
    guardTests: ["svm-money-model-policy.test.ts"],
  },
  {
    id: "svm-consignment-automaton",
    owner: "svm/crates/kargain-consignment-base",
    rule: "Shared Mandate+Recall+ConsignmentBase transitions; require_can_open order; custody=owner move; split via agented-split; payout via claimable-payouts; validator surfaces: consignment-harness (automaton) + kar-fixed-price (mode)",
    guardTests: ["svm-consignment-automaton-policy.test.ts"],
  },
  {
    id: "svm-mode-config-authority",
    owner: "svm/crates/kargain-config-authority::admit_config_authority",
    rule: "Sole pure config-authority admit (unsigned→MissingRequiredSignature, wrong-key→NotOwner); modes(+harness) reach it via consignment-base require_config_authority (PDA then admit); passport / gateway / staking via load-then-admit wrappers; no inline authority-key compare; signed-wrong is Custom(NotOwner) not a Solana built-in owner InstructionError",
    guardTests: ["svm-mode-config-authority-policy.test.ts"],
  },
  {
    id: "svm-config-pda",
    owner: "svm/crates/kargain-config-pda::config_pda",
    rule: "Sole [b\"config\"] program-config PDA recipe parameterized only by program id; passport / gateway / staking / pro-pass seeds.rs pub use; is_bridge_gateway_signer and require_staking_signer call this owner with the bound program id; consign-config and ep_config stay out",
    guardTests: ["svm-s8e-7a-owner-policy.test.ts"],
  },
  {
    id: "svm-freeze-pda",
    owner: "svm/crates/kargain-freeze-pda::freeze_pda",
    rule: "Sole [b\"freeze\"] PermanentFreezeDelegate PDA recipe parameterized only by program id; kar-gateway seeds.rs pub use; kar-passport mint/bridge_mint require_bound_gateway_freeze derives via this owner; kar-pro-pass keeps its own freeze under the pass program id",
    guardTests: ["svm-s8e-7a-owner-policy.test.ts"],
  },
  {
    id: "svm-core-liveness",
    owner: "svm/crates/kargain-core-liveness::is_live_core_asset",
    rule: "Sole Core live-asset predicate (D-17: mpl-core owner + data_len > 1); kargain-passport-asset and kar-pro-pass consume via pub use; address law (ASSET_SEED / PASS_SEED) stays in those owners",
    guardTests: ["svm-s8e-7a-owner-policy.test.ts"],
  },
  {
    id: "svm-core-custody",
    owner: "svm/crates/kargain-consignment-base::core_custody · svm/crates/kargain-passport-asset",
    rule: "Sole Core custody helpers (binding via kargain-passport-asset PDA + kargain-core-liveness re-export, AssetFrozen freeze gate before every public TransferV1, TransferDelegate read, owner/delegate/custody moves); passport keeps its own core_asset CPI door; skip-freeze plant harness-only; modes must not TransferV1CpiBuilder — FixedPrice consumes movers (step 5), Ascending waits for step 6",
    guardTests: ["svm-core-custody-policy.test.ts"],
  },
  {
    id: "svm-fixed-price-core-custody",
    owner: "svm/programs/kar-fixed-price",
    rule: "FixedPrice trades Core passport via shared movers + passport May/registry; no HarnessAsset / load_asset / take_custody / release_custody / is_escrow_approved / self_encumbrance_registered / read_may_open / write_may_open",
    guardTests: ["svm-fixed-price-core-custody-policy.test.ts"],
  },
  {
    id: "svm-ascending-core-custody",
    owner: "svm/programs/kar-ascending + kargain-consignment-base core_custody",
    rule: "Ascending trades Core passport via shared movers + BindPassportProgram + passport status Verified reader; answers false while hold unresolved; HarnessAsset / take_custody / require_can_open banned in Ascending and commercial base (HarnessAsset lives in consignment-harness only)",
    guardTests: ["svm-ascending-core-custody-policy.test.ts"],
  },
  {
    id: "svm-fixed-price-price-owner",
    owner: "svm/crates/kargain-price + svm/programs/kar-fixed-price",
    rule: "FixedPrice fiat/oracle only via kargain-price (PriceUpdateV2_msg@41); admit pins price_program+feed; buy refuses stale/wide/bad/InvalidFeed by name; no Kargain program writes a price account (ForceSeedPriceAccount → HarnessInstructionRetired); stand injects receiver-owned accounts; Ascending stays oracle-banned; ApprovePaymentToken proves mint; SPL buy measures delivery",
    guardTests: ["svm-fixed-price-price-owner-policy.test.ts"],
  },
  {
    id: "svm-ascending-asset-only",
    owner: "svm/programs/kar-ascending",
    rule: "Ascending asset-only — no oracle/quote; OpenDirect→AscendingOpenPath; Bid+FixedPrice Buy share require_full_delivery owner; VERIFIED+active-verifier at open; settle moves no money",
    guardTests: ["svm-ascending-asset-only-policy.test.ts"],
  },
  {
    id: "svm-stand-live-proof",
    owner: "svm/stand/live-*.ts (proof runners imported by test/svm-stand.test.ts)",
    rule: "LIVE proof return values for the outer suite must be chain observations — not PHASE/ERR catalogs, literals, or Keypair/PDA toBase58 in the return object",
    guardTests: ["svm-stand-live-proof-return-policy.test.ts"],
  },
  {
    id: "svm-stand-artifact-bindings",
    owner: "svm/stand/stand-artifact-bindings.ts",
    rule: "LIVE stand proofs attest sha256 of every preloaded .so + git HEAD via withStandArtifactBindings; sole deploy .so hasher under svm/stand; KARGAIN_SVM_STAND_SO_OVERRIDE selects a program artifact path (stand_so_override_missing if absent — never silent fallback); preload e_flags 0x0 / upgradeable 0x3 via svm-deploy-artifact (stand_artifact_wrong_arch)",
    guardTests: ["svm-stand-artifact-bindings-policy.test.ts", "svm-deploy-artifact-policy.test.ts"],
  },
  {
    id: "svm-stand-confirm-readiness",
    owner:
      "svm/stand/stand-tx-confirm.ts · svm/stand/stand-validator-ready.ts · svm/stand/run-stand.sh · svm/stand/deploy-stand-programs.sh · svm/stand/prepare-price-accounts.sh · svm/stand/stand-artifact-bindings.ts",
    rule: "StandConfirmOutcome from signature status vs lastValidBlockHeight (landed_ok | landed_with_error raw err | stand_blockhash_expired | timeout | tx_failed); expiry retries bounded only; refusal facade skipPreflight; typed StandConnection/Transaction (no any / eslint-disable in svm/stand); RPC+websocket readiness named refuse; isolation refuses ports in use / Hardhat :8545 unless STAND_EVM; harness always creates SOLANA_KEYPAIR (standPayerKeypairPath reads that env only); price accounts fixture-default (opt-in clone fails red); deploy-stand-programs never solana config set — every call passes -u/--keypair; airdrop failure red",
    guardTests: [
      "svm-stand-confirm-readiness-policy.test.ts",
      "stand-payer-policy.test.ts",
      "stand-price-clone-policy.test.ts",
      "stand-deploy-config-policy.test.ts",
    ],
  },
  {
    id: "svm-stand-tx-refusal",
    owner:
      "svm/stand/stand-tx-refusal.ts · lib/web3/svm-landed-error.ts",
    rule: "Stand expected-refusal facade over StandConfirmOutcome; InstructionError identity via parseAttributedSvmLandedInstructionError (lib) with logMessages + attributable program ids; expected Custom matches only kind:custom (custom_unattributed fails naming failingProgram); foreign Custom (mpl-core) expected as custom_unattributed+ordinal+required failingProgram — never Kargain ordinal name; landed_with_error only at ≥confirmed so getTransaction logs exist; success = landed_ok outside catch; never Display phrase / JSON-in-message / invent index 0 / ordinal→name fallback",
    guardTests: ["svm-stand-tx-refusal-policy.test.ts"],
  },
  {
    id: "commercial-abi-events",
    owner: "lib/svm/commercial-abi-events.ts",
    rule: "Sole enumerator of the commercial ABI set (COMMERCIAL_CONTRACT_ABIS); assembling a parallel collection from abis.generated is banned except named owners (ponder.config = Ponder registration map)",
    guardTests: [
      "commercial-abi-events-policy.test.ts",
      "svm-event-disposition-policy.test.ts",
    ],
  },
  {
    id: "svm-program-events",
    owner: "lib/svm/commercial-abi-events.ts · svm/crates/kargain-events",
    rule: "Commercial ABI census via commercial-abi-events; structured SVM logs (D-28) encode + sol_log_data only via kargain-events",
    guardTests: [
      "commercial-abi-events-policy.test.ts",
      "svm-event-parity-policy.test.ts",
      "svm-event-disposition-policy.test.ts",
    ],
  },
  {
    id: "svm-raw-ingest",
    owner: "svm-ingest/svm-raw-writer.ts · svm-ingest/ · lib/svm/ingest-slot-discovery.ts",
    rule: "Append-only kargain_svm_raw writes only via svm-raw-writer; projection via svm-projection-writer; provenance reads via ponder-passport-provenance; slot discovery sole owner ingest-slot-discovery (signatures→slots; getBlock only those); RPC 429 sole owner rpc-client (disableRetryOnRateLimit + with429Backoff); live poll sole owner follow-loop (serial, no setInterval overlap); svm-ingest-owned modules live under svm-ingest/ outside Ponder indexing glob",
    guardTests: [
      "svm-raw-ingest-writer-policy.test.ts",
      "svm-raw-ingest-surface-policy.test.ts",
      "svm-projection-writer-policy.test.ts",
      "svm-metadata-snapshot-policy.test.ts",
      "svm-projection-passport-index-policy.test.ts",
      "svm-projection-digest-catalog-policy.test.ts",
      "svm-projection-replay-digest-pg.test.ts",
      "ponder-deploy-retention-policy.test.ts",
      "ponder-indexing-glob-svm-isolation-policy.test.ts",
      "ponder-passport-provenance-policy.test.ts",
      "svm-ingest-loop.test.ts",
      "svm-ingest-follow-loop.test.ts",
      "svm-ingest-ready-surface.test.ts",
    ],
  },
  {
    id: "ponder-indexing-glob",
    owner: "scripts/lib/ponder-indexing-glob.ts",
    rule: "Sole owner of the Ponder indexing-file glob (src/ js/mjs/ts/mts, api+test/spec ignored, dot:false); the indexing and executable identities consume it (entries, no second src walk); svm-ingest:start static import closure ∩ glob = ∅ (closure via policy-scan-helpers collectStaticImportClosure)",
    guardTests: [
      "ponder-indexing-glob-svm-isolation-policy.test.ts",
      "ponder-executable-fingerprint.test.ts",
    ],
  },
  {
    id: "svm-projection-replay-digest",
    owner: "lib/svm/projection-replay-digest.ts · lib/svm/svm-projection-catalog.ts",
    rule: "Projection rebuild digest covers every kargain_svm_projection base table and every live column from the sole catalog selectSql; uncovered/absent column and undefined value types refuse by name; canonical keys are lexicographic; no subset-digest path",
    guardTests: [
      "svm-projection-digest-catalog-policy.test.ts",
      "svm-projection-replay-digest-pg.test.ts",
    ],
  },
  {
    id: "svm-commercial-program-census",
    owner: "lib/svm/ingest-config.ts",
    rule: "Six commercial program ids + blocks slots on COMMERCIAL_ACTIVE; assertSvmCommercialStack + follow set + min(blocks) cursor; mock_staking never followed; runtime never reaches scripts/lib/load-deployment",
    guardTests: ["svm-commercial-program-census-policy.test.ts"],
  },
  {
    id: "ponder-passport-provenance",
    owner: "src/lib/ponder-passport-provenance.ts",
    rule: "Chain-sharded passport_record / uri_history UNION reads only via provenance owner SQL",
    guardTests: ["ponder-passport-provenance-policy.test.ts"],
  },
  {
    id: "ponder-passport-entity",
    owner: "src/lib/ponder-passport-entity.ts",
    rule: "Chain-sharded passport entity UNION reads only via ponder-passport-entity owner SQL; vinCheck (duplicate | no_duplicate_found | unknown) is computed only by attachVinChecks (vinCheckFromDocument): unknown without a document or VIN, duplicate only among other minted passports in the same VM scope across every read namespace, self never counted; no row type carries a vinCheck before it is attached",
    guardTests: [
      "ponder-passport-entity-policy.test.ts",
      "ponder-passport-entity-union.test.ts",
      "metadata-capture-product.test.ts",
      "ponder-kargain-physical-columns-policy.test.ts",
      "passport-entity-absence-policy.test.ts",
    ],
  },
  {
    id: "ponder-metadata-join",
    owner: "src/lib/ponder-metadata-join.ts",
    rule: "Sole SQL join of kargain_metadata documents to passport and listing rows: LEFT JOIN on (namespace, uri) = (chain_id, token_uri | metadata_uri); document fields from columns and the fields jsonb; carries no vinCheck (its sole owner is ponder-passport-entity)",
    guardTests: [
      "ponder-passport-entity-union.test.ts",
      "ponder-read-path-ready.test.ts",
    ],
  },
  {
    id: "ponder-read-namespaces",
    owner: "src/lib/ponder-read-namespaces.ts",
    rule: "UNION ANY(...) namespaces from indexer owner; commercial-active has no process.env or localhost id",
    guardTests: ["ponder-read-namespaces.test.ts"],
  },
  {
    id: "passport-custody-fold",
    owner: "lib/custody/fold.ts",
    rule: "Two-stream custody fold is VM-agnostic; adapters outside fold; no cross-writer timestamp order",
    guardTests: [
      "custody-fold-policy.test.ts",
      "custody-fold.test.ts",
      "custody-fold-route-matrix.test.ts",
    ],
  },
  {
    id: "passport-may-answers",
    owner: "lib/passport/may-answer-accounts.ts",
    rule: "Sole derivation of registry-ordered may-answer PDAs for a passport, intent, and decoded sources; empty prefix or PDA failure refuses by name; simulatePassportMay and FixedPrice open both consume this list",
    guardTests: [
      "open-fixed-price-consignment-policy.test.ts",
      "simulate-passport-may-policy.test.ts",
    ],
  },
  {
    id: "passport-may-simulate",
    owner: "lib/passport/simulate-passport-may.ts",
    rule: "PassportIx::May outcome for SVM permissions only via simulatePassportMay (encode+kit wire+JSON-RPC sim); fee payer = connected SVM session; Custom(20)→not_carried_by_vm; never re-implement may.rs; sole product caller of the Solana transaction-simulation RPC method; may-answer accounts from may-answer-accounts; maySimulateIdentityKey encodes sources+stack (not depsKey:feePayer alone); retainMaySimulateJob keeps prior job on equal key so the commerce-facts hook effect depends on one stable job (no eslint-disable)",
    guardTests: [
      "simulate-passport-may-policy.test.ts",
      "product-eslint-disable-policy.test.ts",
    ],
  },
  {
    id: "product-eslint-disable",
    owner: "app/ · components/ · hooks/ · lib/",
    rule: "No eslint-disable in product roots (app/components/hooks/lib); fix the dependency or type, never suppress",
    guardTests: ["product-eslint-disable-policy.test.ts"],
  },
  {
    id: "passport-commerce-facts",
    owner:
      "lib/passport/passport-commerce-facts.ts · lib/passport/commerce-fact.ts · lib/passport/passport-commerce-rail.ts · hooks/use-passport-commerce-facts.ts · lib/web3/supported-chains.ts · lib/passport/simulate-passport-may.ts",
    rule: "Dual-VM passport commerce chrome: EVM batched may/custodyLocked/encumbrance/modes; SVM mode/challenge/registry facts + may_* from simulatePassportMay inject (never invent hasLiveConsignment false or configured false); CommerceFact = known|pending|refused(KeyedReadCause|SurfaceSupportCause); EVM plan arm brands via wagmiChainOfStack / evmChainOf (N1 corrective); SVM namespaces stay out of branded doors; readPassportCustodyLockLive is the sole RSC custody-lock door (product custodyLocked banned outside this module; never eternal SVM pending; state-PDA derive fail → pda_failed not malformed_response)",
    guardTests: [
      "passport-detail-svm-chrome-policy.test.ts",
      "commerce-fact-status-policy.test.ts",
      "commerce-fact-matrix.test.ts",
      "passport-commerce-facts-svm-resolve.test.ts",
      "simulate-passport-may-policy.test.ts",
      "product-eslint-disable-policy.test.ts",
      "passport-custody-lock-live-policy.test.ts",
    ],
  },
  {
    id: "passport-detail-svm-chrome",
    owner:
      "components/passport/passport-detail-view.tsx · components/passport/passport-actions-panel.tsx · lib/marketplace/passport-custody.ts · lib/passport/passport-owner.ts · lib/web3/protocol-address.ts · lib/web3/supported-chains.ts · lib/passport/passport-commerce-facts.ts",
    rule: "Marketplace passport detail route: no deleted wagmiChainId / eip155WagmiChainId in the import-graph components/hooks (N1: evmWagmiChain soft chrome + branded doors); entity owner is ProtocolOwner (type wall — not text scanners for as 0x / getAddress); escrow custody is namespace-scoped via protocol-address; actions session chrome is txWriteAvailability + TxWriteRefusal only",
    guardTests: [
      "passport-detail-svm-chrome-policy.test.ts",
      "protocol-owner-policy.test.ts",
    ],
  },
  {
    id: "passport-presence-deriver",
    owner:
      "lib/passport/presence.ts · lib/passport/action-surface.ts · lib/passport/bridge-surface.ts · hooks/use-passport-presence.ts · lib/passport/passport-commerce-facts.ts",
    rule: "derivePassportPresence only in named owners; components/routes consume answers; custodyLock on SVM from PassportState decode via commerce-facts (readPassportCustodyLockLive for RSC) — never invent unlocked or treat missing EVM address as pending; location_pending and location_refused never share a sentence; presenceBlocksWrites is a type guard to BlockingPassportPresence; passportAwayActionCopy accepts only BlockingPassportPresence (no empty-string arm for here)",
    guardTests: [
      "passport-presence-owner-policy.test.ts",
      "passport-action-surface.test.ts",
      "passport-detail-svm-chrome-policy.test.ts",
      "passport-presence.test.ts",
      "passport-custody-lock-live-policy.test.ts",
    ],
  },
  {
    id: "ponder-passport-custody",
    owner: "src/lib/ponder-passport-custody.ts",
    rule: "HTTP custody load + fold only via ponder-passport-custody owner",
    guardTests: [
      "custody-fold-consumer-policy.test.ts",
      "custody-fold-policy.test.ts",
    ],
  },
  {
    id: "ponder-read-path-readiness",
    owner: "src/lib/ponder-read-path-ready.ts",
    rule: "Read-path readiness owns projection relation checks and executes the same empty-arm UNION query forms as product reads; declared↔served facts fail both directions",
    guardTests: ["ponder-read-path-ready.test.ts", "ponder-http-freshness-policy.test.ts"],
  },
  {
    id: "svm-ingest-ready-surface",
    owner: "svm-ingest/http-health.ts",
    rule: "svm-ingest /ready serves declared progress facts only; bootstrap_range_not_enumerated readable from the surface",
    guardTests: ["svm-ingest-ready-surface.test.ts"],
  },
  {
    id: "svm-devnet-evidence-write",
    owner: "scripts/lib/svm-devnet-evidence-write.ts",
    rule: "Sole additive writer for deployments/svm-{eid}.json; refuse drop / digest absence / deploySlot move",
    guardTests: ["svm-devnet-evidence-write-policy.test.ts"],
  },
  {
    id: "svm-devnet-bind-modes",
    owner: "scripts/svm-devnet-bind-modes.ts",
    rule: "Sole Devnet mode↔passport bind+register door: BindPassportProgram ×2 + AddEncumbranceSource ×2 via encodeSvmInstruction+deriveSvmPda; state-first skip; foreign binding refuses by name; prefixes fp-ans/asc-ans; dry-run default prints measured readback via decodeCommerceConfig/decodeAscendingConfig/decodePassportConfig/decodePassportBinding (no script hand-parse of config bytes); unsettable fields named (guardian settable via SetGuardian; platform InitConfig-only)",
    guardTests: ["svm-devnet-bind-modes-policy.test.ts"],
  },
  {
    id: "svm-mode-init-params",
    owner: "scripts/lib/svm-mode-init-params.ts",
    rule: "Sole InitConfig parameter source for svm-devnet-init-modes: SOLANA_PLATFORM_RECIPIENT / SOLANA_FORFEIT_RECIPIENT / SOLANA_GUARDIAN required; guardian≠authority; platform≡forfeit only with explicit ack flag + printed line; bond/window/fee from named constants (SVM_ASCENDING_CHALLENGE_BOND_LAMPORTS, ASCENDING_CHALLENGE_WINDOW, MARKETPLACE_FEE_BPS) — no script literals or forfeit-as-platform invent",
    guardTests: ["svm-mode-init-params-policy.test.ts"],
  },
  {
    id: "svm-startup-retention",
    owner: "lib/svm/startup-retention.ts",
    rule: "RPC retention of required ingest start slot is one predicate; ingest loop and upgrade dry-run consume it",
    guardTests: ["svm-startup-retention-policy.test.ts"],
  },
  {
    id: "svm-agave-cli",
    owner: "scripts/lib/svm-agave-cli.ts",
    rule: "Build and upgrade find Agave and cargo the same way as the stand; missing or unstartable tools refuse with the cause; versions come from agave-pin.ts",
    guardTests: ["svm-agave-cli-policy.test.ts"],
  },
  {
    id: "svm-upgrade-command",
    owner: "scripts/svm-upgrade-in-place.ts",
    rule: "One upgrade command for any subset of the six commercial programs in ADR 0026 §f order; dry-run reads the chain; deployer key is materialized and shredded; no default Solana CLI key; leftover buffers close; SetGuardian is not part of the operation",
    guardTests: ["svm-upgrade-command-policy.test.ts"],
  },
  {
    id: "svm-deploy-artifact",
    owner: "scripts/lib/svm-deploy-artifact.ts",
    rule: "Sole SBF artifact owner: stand_preload → svm/target/deploy e_flags 0x0 (arch only; stand attests git); stand_upgradeable → svm/target/stand-v3 e_flags 0x3 (arch only; harness programs; no shipping manifest); upgradeable_ship → svm/target/deploy-v3 e_flags 0x3 + deploy-artifact.manifest.json (gitHead/sha256); cargo-build-sbf only via --arch + --sbf-out-dir; upgrade/extend resolve refuse dirty/stale/sha/arch by name and write sourceGitHead from manifest only; no --so-dir; no dual soPathForEvidenceKey",
    guardTests: ["svm-deploy-artifact-policy.test.ts"],
  },
  {
    id: "svm-upgrade-in-place-capacity",
    owner: "scripts/lib/svm-upgrade-in-place-assert.ts",
    rule: "Upgradeable program-data capacity vs artifact size and payer vs solana-rent buffer cost refuse by name before any upgrade write; no auto-extend",
    guardTests: ["svm-upgrade-in-place-capacity-policy.test.ts"],
  },
  {
    id: "svm-program-extend-plan",
    owner: "scripts/lib/svm-program-extend-plan.ts",
    rule: "Maintainer-approved program-data extend ADDITIONAL_BYTES = ceil(artifact×5/4) − deployed; accepted --programs = commercial census evidence keys only; each row kind required|headroom|none from measured artifact vs deployed (never program-name lists); upgrade path never calls extend",
    guardTests: ["svm-program-extend-plan-policy.test.ts"],
  },
  {
    id: "svm-rpc-max-supported-transaction-version",
    owner:
      "lib/svm/rpc-max-supported-transaction-version.ts · lib/svm/rpc-block-transactions.ts · lib/svm/solana-json-rpc.ts",
    rule: "Sole maxSupportedTransactionVersion ceiling (1); ingest getBlock = JSON-RPC + wire mapper (never Connection.getBlock); product svm-rpc shares postSolanaJsonRpc; every postSolanaJsonRpc call requires explicit timeoutMs (no hidden default); ingest Connection uses fetch+AbortSignal with its class bound",
    guardTests: [
      "svm-rpc-transaction-version-policy.test.ts",
      "svm-ingest-rpc-client-version.test.ts",
    ],
  },
  {
    id: "node-runtime-version",
    owner: ".node-version",
    rule: "Exact Node.js x.y.z for CI, Docker images, engines major, and @types/node major",
    guardTests: ["deploy-ponder-svm-ingest-ci-policy.test.ts"],
  },
  {
    id: "erpc-image-pin",
    owner: "lib/architecture/erpc-pin.ts",
    rule: "ADR 0022: sole eRPC image pin (version, digest, Apache-2.0); evidence and Compose read erpcImageRef(); floating tag without digest is red",
    guardTests: ["erpc-pin-policy.test.ts"],
  },
  {
    id: "erpc-writer-transport",
    owner: "lib/architecture/erpc-writer-transport.ts",
    rule: "ADR 0022: sole writer-facing commercial eRPC facts (URL per chain, getLogsMaxAllowedRange); data-only (no imports); upstreams/floors/budgets/cache stay outside; chain-set agreement with commercialEip155Ids is a policy test; no env commercial RPC URL",
    guardTests: ["erpc-writer-transport-policy.test.ts"],
  },
  {
    id: "erpc-config-mounts",
    owner: "lib/architecture/erpc-config-mounts.ts",
    rule: "ADR 0022 §h: sole eRPC container mount list (file-by-file, read-only); equals the evidence TS config import closure; never the repository root",
    guardTests: ["erpc-config-mounts-policy.test.ts"],
  },
  {
    id: "erpc-config-identity",
    owner: "lib/architecture/erpc-config-identity.ts",
    rule: "ADR 0022 §h / #138: sole eRPC configuration identity (image pin + ERPC_PRODUCTION_CONFIG_MOUNT_PATHS bytes); no second mount list; deploy recreates erpc when the digest changes",
    guardTests: ["erpc-config-identity-policy.test.ts"],
  },
  {
    id: "erpc-upstream-config",
    owner: "lib/architecture/erpc-upstream-config.ts",
    rule: "ADR 0022 §g/#144: sole commercial eRPC upstream table + config builder; production and harness differ only by the table; builder imports only erpc-writer-transport; never imported by the writer",
    guardTests: ["erpc-upstream-config-policy.test.ts"],
  },
  {
    id: "deploy-ponder-svm-ingest-ci",
    owner:
      ".github/workflows/ci.yml · .github/workflows/deploy-ponder.yml · .github/workflows/deploy-svm-ingest.yml · lib/architecture/ci-verify-partition.ts · scripts/ci-affected-areas.ts · scripts/ci-gates-aggregate.ts · scripts/ci-exclude-docs-area.ts · scripts/lib/workflow-push-paths.ts · scripts/ponder-deploy.sh · scripts/lib/svm-ingest-readiness-probe.ts",
    rule: "Trunk CI (ci.yml) declares CI_JOBS (always-on + e2e + svm + svm-ingest) with required aggregator job gates (sole owner lib/architecture/ci-verify-partition); always-on runs compile/typecheck/lint/every CI_GATE_SCRIPTS member/build; Install includes svm/lab frozen-lockfile (svm/tsconfig paths); toolchain jobs run pnpm test:e2e / test:svm+test:svm-stand / test:svm-ingest after scripts/ci-exclude-docs-area.ts drops AREA_GATE_MAP.docs.paths from the checkout (refuse dirty tree; never checkout -f; patterns from docsAreaSparseCheckoutPatterns only); pull_request path filters via AREA_GATE_MAP.paths + ci-affected-areas (non-PR including workflow_call runs every job); deploy workflows needs: gates via workflow_call; test:ci = test:verify ∖ DEPLOY_MACHINE_VERIFY_SUITES; outside CI only DEPLOY_MACHINE_VERIFY_SUITES and opt-in test:vincent:live; Ponder never lists svm-ingest paths; svm-ingest never builds ponder; ponder deploy job is require-master plus one SSH step that locks, checks out DEPLOY_SHA and execs scripts/ponder-deploy.sh with the dispatch operation passed by env (no inline evidence, docker, or install in the workflow), and the host script runs only git, docker and bash builtins (no compose build, no unscoped image prune); svm-ingest deploy probes /ready via scripts/lib/svm-ingest-readiness-probe.ts (HTTP 200 only); secrets context and job-level secrets: only inside jobs.deploy of .github/workflows/deploy-ponder.yml and deploy-svm-ingest.yml (sole owner deploy-vps-secret-policy); those workflows allow only push to master (push keys ⊆ branches|paths|paths-ignore) and workflow_dispatch; each gates job is exactly uses ./.github/workflows/ci.yml; each deploy job needs: gates and has no if; per-service concurrency + server .deploy.lock flock; SHA-pinned checkout; deploy_evidence lines; on.push.paths is parsed and matched only by scripts/lib/workflow-push-paths.ts; every Ponder deploy input (executable graph, executable artifacts, package.json) and every svm-ingest deploy input (svm-ingest:start closure, Dockerfile.svm-ingest, package.json, pnpm-lock.yaml) matches one",
    guardTests: [
      "deploy-ponder-svm-ingest-ci-policy.test.ts",
      "deploy-vps-secret-policy.test.ts",
      "ensure-svm-lab-modules.test.ts",
      "svm-ingest-readiness-probe.test.ts",
      "ci-affected-areas-policy.test.ts",
    ],
  },
  {
    id: "ponder-deploy-identity",
    owner:
      "scripts/lib/ponder-executable-fingerprint.ts · scripts/lib/ponder-indexing-env-census.ts · scripts/lib/static-import-specifiers.ts · scripts/lib/ponder-readiness-probe.ts",
    rule: "ADR 0016 §b: two identities from one import-graph walk — indexing (ponder.config.ts, ponder.schema.ts, the indexing glob, Dockerfile.ponder, pnpm-lock.yaml, package runtime slice) names the schema k_<40 hex>; executable adds src/api/index.ts and docker-compose.yml and decides recreate; indexing ⊆ executable or refuse; neither is Ponder build_id; static imports via static-import-specifiers (ts.preProcessFile); every process.env read in the indexing closure is classified by the census (database | transport | local) in both directions; a deploy env carrying a removed key (REMOVED_INDEXING_ENV_KEYS, start-block family, or address key), DATABASE_SCHEMA, or local mode refuses by key; readiness modes answered (any HTTP answer) and ready200",
    guardTests: [
      "ponder-executable-fingerprint.test.ts",
      "ponder-indexing-env-census-policy.test.ts",
      "ponder-indexing-metadata-closure-policy.test.ts",
      "static-import-specifiers.test.ts",
      "ponder-readiness-probe.test.ts",
      "deploy-preflight.test.ts",
      "deploy-ponder-svm-ingest-ci-policy.test.ts",
    ],
  },
  {
    id: "ponder-deploy-switch",
    owner:
      "scripts/lib/ponder-deploy-switch.ts · scripts/lib/ponder-deploy-state.ts · scripts/lib/ponder-deploy-retention.ts · scripts/lib/ponder-deploy-journal.ts · scripts/ponder-deploy-step.ts · scripts/lib/erpc-deploy-health.ts · scripts/ponder-deploy.sh",
    rule: "ADR 0016 §e–§k / #138: <repo>:writer is the only writer pointer and .ponder-deploy/state.json {current, previous, switching} the only record; switching is written ahead of any retag and resolved on the next run; state replaces on rename; first run adopts the running container as legacy schema kargain only after /ready answers; observation defects refuse by name before any effect; current and previous never share a schema; retention drops only owned schemas (k_<40 hex> or kargain) outside {current, previous} and never kargain_svm_*, ponder_sync or the RPC cache; host effects go through the step journal and replay to the same point; ensureErpc (up on match, force-recreate on identity change, running observe, /healthcheck) runs before writer preflight and on rollback; planted preflight-before-erpc and config-change-without-recreate are red",
    guardTests: [
      "ponder-deploy-state.test.ts",
      "ponder-deploy-crash-injection.test.ts",
      "ponder-deploy-retention-policy.test.ts",
      "ponder-deploy-journal.test.ts",
      "erpc-deploy-ensure-policy.test.ts",
      "erpc-deploy-health.test.ts",
    ],
  },
  {
    id: "ponder-writer-schema",
    owner: "src/lib/ponder-writer-schema.ts",
    rule: "ADR 0016 §d: product raw SQL qualifies every Ponder table through ponderQualifiedTable, whose schema is the writer image's DATABASE_SCHEMA validated as k_<40 hex> or kargain (missing or invalid refuses by name); no src/ read names kargain.<table> (only kargain_svm_* is literal)",
    guardTests: ["ponder-writer-schema.test.ts", "ponder-writer-schema-policy.test.ts"],
  },
  {
    id: "lib-src-layering",
    owner: "test/lib-src-layering-policy.test.ts",
    rule: "No module under lib/ imports from src/ (keeps shared facts out of the Ponder indexing glob)",
    guardTests: ["lib-src-layering-policy.test.ts"],
  },
  {
    id: "lib-scripts-boundary",
    owner: "lib/svm/devnet-evidence.ts · lib/** import graph",
    rule: "lib/ must not import scripts/; SVM deploy evidence types live in lib, loaders in scripts",
    guardTests: ["lib-scripts-boundary-policy.test.ts"],
  },
  {
    id: "typecheck-project-membership",
    owner: "lib/architecture/typecheck-projects.ts",
    rule: "Every TypeScript file is a root of exactly one typecheck project; typecheck runs all",
    guardTests: ["typecheck-project-membership-policy.test.ts"],
  },
  {
    id: "hardhat-test-suites",
    owner:
      "lib/architecture/hardhat-test-suites.ts · scripts/run-hardhat-test.ts",
    rule: "pnpm test runs exactly HARDHAT_NATIVE_SUITES (explicit Hardhat testFiles); never recursive discover-all under test/; Hardhat-importing suites ≡ declared list ∪ e2e-local (test:e2e only); every other test/*.test.ts is named in a test:* gate (test:unit for helper units)",
    guardTests: ["hardhat-test-suites-policy.test.ts"],
  },
  {
    id: "ts-nocheck",
    owner: "lib/architecture/ts-nocheck.ts",
    rule: "No tracked TypeScript file carries a file-wide @ts-nocheck pragma outside the named exception list",
    guardTests: ["ts-nocheck-policy.test.ts"],
  },
  {
    id: "local-docker",
    owner: "lib/architecture/local-docker.ts",
    rule: "Scripts that run Docker are classified; harnesses trap and remove with volumes; unscoped prune only where assigned; .dockerignore ⊇ .gitignore build-context form; harness-postgres sourced_helper owns start/TCP ready; STARTED before create so readiness timeout still rm -v",
    guardTests: [
      "local-docker-policy.test.ts",
      "harness-postgres-teardown-policy.test.ts",
    ],
  },
  {
    id: "path-document-refs",
    owner:
      "lib/architecture/path-document-refs.ts · lib/architecture/generated-output-roots.ts",
    rule: "Markdown relative links resolve; documents-root paths and globs resolve; ignored TS/JS path literals lie under declared generated-output roots; LOCAL_OUTPUT_DIRECTORIES is derived from that declaration",
    guardTests: ["path-document-refs-policy.test.ts"],
  },
  {
    id: "svm-6d2-measure",
    owner: "svm/lab/scripts/measure-6d2.ts",
    rule: "6d-2 time-proof measure names H1–H4 and TransferV1 isolation A/B/C; policy pins names only (no live LiteSVM/validator gate)",
    guardTests: ["svm-6d2-measure-policy.test.ts"],
  },
  {
    id: "scratch-reachability",
    owner: "test/scratch-reachability.ts",
    rule: "Every svm/lab/scripts file is package.json-reachable or RESULTS-cited; every package.json script file target exists",
    guardTests: ["scratch-reachability-policy.test.ts"],
  },
  {
    id: "ponder-optional-contract-on",
    owner:
      "src/lib/ponder-optional-contract-on.ts · src/lib/ponder-optional-contract-events.ts",
    rule: "FixedPrice/Ascending/Gateway handlers register via onOptionalContractEvent; event name binds ABI args (ContractEventArgsFromTopics); no unbound eventArgs",
    guardTests: ["ponder-optional-contract-on-policy.test.ts"],
  },
  {
    id: "ponder-rpc-capability",
    owner:
      "scripts/lib/ponder-rpc-probe.ts · scripts/lib/ponder-env.ts · lib/architecture/erpc-writer-transport.ts · lib/architecture/erpc-upstream-config.ts",
    rule: "Writer commercial RPC is erpc-writer-transport (commercialErpcRpcUrl + getLogs range); upstream admission reads the production table (ADR 0022 §b: primary vs protected; null/empty never admitted) via pnpm erpc:upstream-probe; deploy preflight proves each commercial start block through eRPC; eRPC error causes name budget_exhausted (refuses) vs history_pruned vs ADR 0013 rate_limited (does not refuse); no PONDER_RPC_URLS_* / PONDER_GETLOGS_BLOCK_RANGE_*; no URL defaults; no maxRequestsPerSecond",
    guardTests: [
      "ponder-rpc-probe.test.ts",
      "ponder-rpc-runtime-policy.test.ts",
      "erpc-upstream-config-policy.test.ts",
      "erpc-writer-transport-policy.test.ts",
    ],
  },
  {
    id: "chain-block-time",
    owner: "lib/architecture/chain-block-time.ts",
    rule: "Ponder finalized-block search stays near the head only when the assumed block time (installed viem chain blockTime, else Ponder 1 s) is at most the chain value measured from two timestamps a stated distance apart; deploy preflight reads through eRPC and daily canaries read a production primary; the check refuses when the assumed value is larger; a canary rate_limited result is a finding that no measurement was taken",
    guardTests: [
      "chain-block-time.test.ts",
      "deploy-preflight.test.ts",
      "provider-canary-verdicts.test.ts",
    ],
  },
  {
    id: "env-example-coverage",
    owner:
      "scripts/lib/env-example-coverage.ts · scripts/lib/ponder-indexing-env-census.ts (scanProcessEnvReads) · .env.example",
    rule: "Every process.env key or prefix read in the union of app trees (app|components|hooks|lib), the Ponder executable closure (collectPonderGraph), and the svm-ingest static-import closure appears in .env.example as KEY= or # KEY= (prefixes as KEY_<id>=); injected env bindings are resolved by scanProcessEnvReads; remaining opaque reads fail; planted missing / opaque / prefix-without-placeholder cases fail the coverage policy",
    guardTests: ["env-example-coverage-policy.test.ts"],
  },
  {
    id: "provider-registry",
    owner:
      "lib/architecture/providers.ts · lib/architecture/provider-canaries/ · docs/engineering/providers.md",
    rule: "Every external endpoint base is one registry entry with an owner module, a class, and a canary or a recorded reason; registry ids equal docs/engineering/providers.md ids; canary verdicts are pure and proven red on planted drift with the rendered issue body",
    guardTests: [
      "provider-registry-policy.test.ts",
      "provider-canary-verdicts.test.ts",
    ],
  },
  {
    id: "provider-host-policy",
    owner: "lib/architecture/providers.ts (PROVIDERS · PROVIDER_HOST_DEBT)",
    rule: "Every concrete http(s)/ws(s) literal in product TS, workflow YAML and tracked shell matches one registry base and sits in its owner, a recorded co-holder, or the shrink-only debt set; debt that gains or loses an entry is red; loopback exempt",
    guardTests: ["provider-host-policy.test.ts"],
  },
] as const;

export const ARCHITECTURAL_CHOKEPOINT_IDS: readonly string[] =
  ARCHITECTURAL_CHOKEPOINTS.map((c) => c.id);
