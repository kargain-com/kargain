/**
 * S8-D4 unit 3 — FixedPrice OpenDirect dual-VM owner:
 * EVM openDirect four-arg pin; SVM native-only; lib/commerce send door;
 * listing-edit / sell-panel session chrome; missing-value refusals.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AccountRole,
  decompileTransactionMessage,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";

import {
  DENOMINATION_KIND,
  ZERO_CURRENCY_CODE,
} from "@/lib/commerce/denomination";
import { ZERO_ADDRESS } from "@/lib/commerce/consignment";
import {
  assembleOpenFixedPriceConsignmentAccounts,
  buildEvmOpenFixedPriceConsignmentCall,
  executeOpenFixedPriceConsignment,
  planOpenFixedPriceConsignment,
} from "@/lib/commerce/open-fixed-price-consignment";
import { ENCUMBRANCE_INTENT } from "@/lib/commerce/consignment";
import { commerceFactKnown } from "@/lib/passport/commerce-fact";
import { deriveMayAnswerAccounts } from "@/lib/passport/may-answer-accounts";
import { simulatePassportMay } from "@/lib/passport/simulate-passport-may";
import { deriveSellSurface } from "@/lib/passport/sell-surface";
import {
  encodePassportConfigWithSources,
  hexToBytes,
  passportConfigLayout,
  type EncumbranceSourceDecoded,
} from "@/lib/svm/decode-account-state";
import {
  deriveSvmPda,
  deriveSvmPdaForProgram,
} from "@/lib/svm/derive-pda";
import { tokenIdToBytes32 } from "@/lib/svm/event-payload-decode";
import { svmPubkeyToBytes32 } from "@/lib/web3/protocol-address";
import { svmAccountData } from "@/lib/web3/svm-rpc";
import {
  mplCoreProgramId,
  systemProgramId,
} from "@/lib/svm/foreign-programs";
import {
  DISCONNECTED_ACCOUNT,
  svmActiveAccountFromAddress,
  wrongVmActionCopy,
} from "@/lib/web3/active-account";
import { commercialSvmNamespaceIds, requireSvmCommercialActive, type CommercialRegistry, type SvmCommercialActiveStack } from "@/lib/web3/commercial-active";
import type { SvmSignAndSendPort } from "@/lib/web3/svm-write-adapter";
import {
  txWriteAvailabilityForCapability,
  txWriteRefusalMessage,
  txWriteRefusalTitle,
} from "@/lib/web3/tx-write-availability";
import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";
import {
  vmBranchViolationInSource,
  VM_BRANCH_ALLOWLIST,
} from "./network-vm-component-policy.test.ts";

const SOLANA_NS = 2_000_040_168;
/** Stand-shaped program id — not in COMMERCIAL_ACTIVE registry gate. */
const STAND_FP_PROGRAM = "3LrpJXEKoLgxaVfvKwSFnu7nTQYhU7mMjZohN7jLmtvT";
const SELL_DISCONNECTED_TITLE =
  "Connect your wallet to list or authorize a sale.";
const EDIT_DISCONNECTED_TITLE = "Connect wallet to manage this listing.";

/** Adapter-door scan: parallel hand-roll / web3.js are red. */
function commerceOpenAdapterViolations(source: string): string[] {
  const hits: string[] = [];
  if (/@solana\/web3\.js/.test(source)) hits.push("web3.js import");
  if (/\bConnection\b/.test(source)) hits.push("Connection");
  if (/\bTransactionInstruction\b/.test(source)) hits.push("TransactionInstruction");
  if (/Buffer\.from\(\[7/.test(source)) hits.push("hand-rolled OpenDirect buffer");
  if (!/sendSvmInstruction/.test(source)) hits.push("missing sendSvmInstruction");
  if (!/writeEvmContract/.test(source)) hits.push("missing writeEvmContract");
  return hits;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_REL = "lib/commerce/open-fixed-price-consignment.ts";
const HOOK_REL = "hooks/use-open-fixed-price-consignment.ts";
const EDIT_REL = "components/marketplace/listing-edit-client.tsx";
const SELL_REL = "components/passport/passport-sell-panel.tsx";

const MOCK_BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(7));
const tokenId = "42";

function pubkeyBytes(base58: string): Uint8Array {
  return hexToBytes(svmPubkeyToBytes32(base58).slice(2));
}

function sourceRow(
  programId: string,
  prefix: string,
): {
  programIdBytes: Uint8Array;
  seedPrefixBytes: Uint8Array;
} {
  return {
    programIdBytes: pubkeyBytes(programId),
    seedPrefixBytes: new TextEncoder().encode(prefix),
  };
}

function decodedSource(programId: string, prefix: string): EncumbranceSourceDecoded {
  const row = sourceRow(programId, prefix);
  return {
    programId,
    seedPrefix: prefix,
    programIdBytes: row.programIdBytes,
    seedPrefixBytes: row.seedPrefixBytes,
  };
}

async function fetchPassportConfigFor(
  stack: SvmCommercialActiveStack,
  sources: readonly { programIdBytes: Uint8Array; seedPrefixBytes: Uint8Array }[],
  derivePda: typeof deriveSvmPda | typeof deriveSvmPdaForProgram,
) {
  const configPda = await derivePda({
    recipe: "kar-passport/config",
    programId: stack.karPassport,
  });
  if (!configPda.ok) {
    throw new Error(`config pda: ${configPda.cause}:${configPda.detail}`);
  }
  const data = encodePassportConfigWithSources(
    hexToBytes(passportConfigLayout().goldenHex),
    sources,
  );
  return async (account: string) => {
    if (account !== configPda.address) {
      return {
        ok: false as const,
        cause: "account_not_found" as const,
        detail: account,
      };
    }
    return {
      ok: true as const,
      value: svmAccountData(data, stack.karPassport),
    };
  };
}

function ownerSource(): string {
  return readFileSync(path.join(ROOT, OWNER_REL), "utf8");
}

function editSource(): string {
  return readFileSync(path.join(ROOT, EDIT_REL), "utf8");
}

function sellSource(): string {
  return readFileSync(path.join(ROOT, SELL_REL), "utf8");
}

function assertEvmCallPin(
  call: {
    functionName: string;
    args: readonly unknown[];
  },
  tid: string,
  kind: number,
  currency: `0x${string}`,
  asset: `0x${string}`,
  price: bigint,
): void {
  assert.equal(call.functionName, "openDirect");
  assert.equal(call.args.length, 4);
  assert.equal(call.args[0], BigInt(tid));
  assert.deepEqual(call.args[1], { kind, currencyCode: currency });
  assert.equal(call.args[2], asset);
  assert.equal(call.args[3], price);
}

describe("open-fixed-price-consignment policy", () => {
  it("EVM pin: openDirect + four-arg shape", () => {
    const call = buildEvmOpenFixedPriceConsignmentCall({
      address: "0xEc97fC815055CBD51746F7D6966340a1318Ac6F8",
      tokenId,
      denominationKind: DENOMINATION_KIND.Fiat,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
      price: 1_000_000n,
      chainId: 84532,
    });
    assertEvmCallPin(
      call,
      tokenId,
      DENOMINATION_KIND.Fiat,
      ZERO_CURRENCY_CODE,
      ZERO_ADDRESS,
      1_000_000n,
    );
    assert.equal(call.chainId, 84532);
    assert.equal(call.abi.length > 0, true);
  });

  it("planted wrong arity / rename is red against pin helper", () => {
    assert.throws(() => {
      assertEvmCallPin(
        {
          functionName: "openDirect",
          args: [BigInt(tokenId), { kind: 0, currencyCode: ZERO_CURRENCY_CODE }],
        },
        tokenId,
        0,
        ZERO_CURRENCY_CODE,
        ZERO_ADDRESS,
        1n,
      );
    });
    assert.throws(() => {
      assertEvmCallPin(
        {
          functionName: "openFromMandate",
          args: [
            BigInt(tokenId),
            { kind: 0, currencyCode: ZERO_CURRENCY_CODE },
            ZERO_ADDRESS,
            1n,
          ],
        },
        tokenId,
        0,
        ZERO_CURRENCY_CODE,
        ZERO_ADDRESS,
        1n,
      );
    });
  });

  it("assemble metas: one may answer per source, T-open-answers at the end", () => {
    const open = "OpenAnswer1111111111111111111111111111111";
    const extra = "AscAnswer11111111111111111111111111111111";
    const metas = assembleOpenFixedPriceConsignmentAccounts({
      seller: "Seller111111111111111111111111111111111",
      config: "Config111111111111111111111111111111111",
      binding: "Binding1111111111111111111111111111111",
      passportConfig: "PassCfg1111111111111111111111111111111",
      asset: "Asset1111111111111111111111111111111111",
      challenge: "Challenge11111111111111111111111111111",
      mayAnswers: [open, extra],
      consign: "Consign1111111111111111111111111111111",
      custody: "Custody111111111111111111111111111111",
      system: systemProgramId(),
      payer: "Seller111111111111111111111111111111111",
      core: mplCoreProgramId(),
      answerLeave: "Leave111111111111111111111111111111111",
      answerOpen: open,
    });
    assert.equal(metas.length, 15);
    assert.equal(metas[0]!.role, AccountRole.READONLY_SIGNER);
    assert.equal(metas[6]!.address, open);
    assert.equal(metas[6]!.role, AccountRole.READONLY);
    assert.equal(metas[7]!.address, extra);
    assert.equal(metas[7]!.role, AccountRole.READONLY);
    assert.equal(metas[14]!.address, open);
    assert.equal(metas[14]!.role, AccountRole.WRITABLE);
    assert.equal(metas[11]!.role, AccountRole.WRITABLE_SIGNER);
  });

  it("missing price / fiat / non-native refuse without send", async () => {
    const ns = commercialSvmNamespaceIds()[0];
    assert.ok(ns != null);
    const stack = requireSvmCommercialActive(ns!);
    const account = svmActiveAccountFromAddress(
      "Seller111111111111111111111111111111111",
    );
    const base = {
      account,
      chainId: Number(stack.namespace),
      tokenId,
      denominationKind: DENOMINATION_KIND.Asset,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
    };

    const zero = await planOpenFixedPriceConsignment({
      ...base,
      price: 0n,
    });
    assert.equal(zero.ok, false);
    if (!zero.ok) assert.equal(zero.cause, "invalid_price");

    const fiat = await planOpenFixedPriceConsignment({
      ...base,
      denominationKind: DENOMINATION_KIND.Fiat,
      price: 1n,
    });
    assert.equal(fiat.ok, false);
    if (!fiat.ok) assert.equal(fiat.cause, "fiat_not_supported");

    const spl = await planOpenFixedPriceConsignment({
      ...base,
      settlementAsset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      price: 1n,
    });
    assert.equal(spl.ok, false);
    if (!spl.ok) assert.equal(spl.cause, "settlement_not_native");

    let sent = false;
    await assert.rejects(
      () =>
        executeOpenFixedPriceConsignment({
          ...base,
          price: 0n,
          writeEvmContract: async () => {
            sent = true;
            return "0xabc" as `0x${string}`;
          },
          svmPort: {
            signAndSendTransaction: async () => {
              sent = true;
              return new Uint8Array(64);
            },
          } satisfies SvmSignAndSendPort,
          fetchBlockhash: async () =>
            ({
              ok: true as const,
              value: {
                blockhash: MOCK_BLOCKHASH,
                lastValidBlockHeight: 1_000_000n,
              },
            }) as const,
        }),
      /price|invalid_price/i,
    );
    assert.equal(sent, false);
  });

  it("SVM plan encodes OpenDirect from the PassportConfig registry read", async () => {
    const ns = commercialSvmNamespaceIds()[0];
    assert.ok(ns != null);
    const stack = requireSvmCommercialActive(ns!);
    const account = svmActiveAccountFromAddress(stack.deployer);
    const fetchAccountData = await fetchPassportConfigFor(
      stack,
      [sourceRow(stack.fixedPriceConsignment!, "fp-ans")],
      deriveSvmPda,
    );
    const planned = await planOpenFixedPriceConsignment({
      account,
      chainId: Number(stack.namespace),
      tokenId,
      denominationKind: DENOMINATION_KIND.Asset,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
      price: 2_000_000n,
      fetchAccountData,
    });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    if (!planned.ok || planned.vm !== "svm") return;
    assert.equal(planned.plan.programId, stack.fixedPriceConsignment);
    assert.equal(planned.plan.data[0], 7); // OpenDirect index
    assert.equal(planned.plan.accounts.length, 14);
    assert.equal(planned.plan.feePayer, stack.deployer);
  });

  it("listing-edit + sell-panel: TxWriteRefusal, no requireEvmSession, owner consume", () => {
    const edit = editSource();
    const sell = sellSource();
    assert.match(edit, /TxWriteRefusal/);
    assert.match(edit, /txWriteAvailability/);
    assert.match(edit, /openFixedPriceConsignment|useOpenFixedPriceConsignment/);
    assert.doesNotMatch(edit, /requireEvmSession/);
    assert.doesNotMatch(edit, /functionName:\s*["']openDirect["']/);
    assert.match(edit, /SETTLEMENT_NOTE_SVM_REFUSAL|Payment instructions are not available/);

    assert.match(sell, /TxWriteRefusal/);
    assert.match(sell, /txWriteAvailability/);
    assert.doesNotMatch(sell, /requireEvmSession/);
    assert.doesNotMatch(sell, /EvmSessionRefusal/);
  });

  it("lib/commerce OpenDirect sends only via adapters (scan)", () => {
    const src = ownerSource();
    assert.deepEqual(commerceOpenAdapterViolations(src), []);
    const plantedHandRoll = `${src}\nconst data = Buffer.from([7, 0]);\n`;
    assert.ok(
      commerceOpenAdapterViolations(plantedHandRoll).includes(
        "hand-rolled OpenDirect buffer",
      ),
      "planted Buffer.from([7 must be red",
    );
    const plantedWeb3 = `import { Connection } from "@solana/web3.js";\n${src}`;
    assert.ok(
      commerceOpenAdapterViolations(plantedWeb3).includes("web3.js import"),
      "planted web3.js import must be red",
    );
  });

  it("blocked openConsignmentPermission offers no FixedPrice CTA (red→green)", () => {
    const available = deriveSellSurface({
      isOwner: true,
      hasLiveConsignment: commerceFactKnown(false),
      fixedPriceConfigured: true,
      ascendingConfigured: false,
      openConsignmentPermission: { status: "available" },
      isActiveVerifier: false,
      passportStatus: "UNVERIFIED",
      fixedPriceMandate: commerceFactKnown(null),
      ascendingMandate: commerceFactKnown(null),
      now: 2_000_000_000,
    });
    assert.equal(available.showFixedPriceOpen, true);

    const blocked = deriveSellSurface({
      isOwner: true,
      hasLiveConsignment: commerceFactKnown(false),
      fixedPriceConfigured: true,
      ascendingConfigured: false,
      openConsignmentPermission: { status: "blocked", cause: "refused" },
      isActiveVerifier: false,
      passportStatus: "UNVERIFIED",
      fixedPriceMandate: commerceFactKnown(null),
      ascendingMandate: commerceFactKnown(null),
      now: 2_000_000_000,
    });
    assert.equal(blocked.showFixedPriceOpen, false);
    assert.equal(blocked.closedCause, "permission_blocked");

    // Planted defect: closedCause permission_blocked but List still offered.
    const plantedOffersWhileBlocked = (s: typeof blocked) =>
      s.closedCause === "permission_blocked" && s.showFixedPriceOpen === true;
    assert.equal(plantedOffersWhileBlocked(blocked), false);
    assert.equal(
      plantedOffersWhileBlocked({ ...blocked, showFixedPriceOpen: true }),
      true,
      "control: planted offer-while-blocked must be detectable as red",
    );
  });

  it("stand-shaped unregistered FixedPrice: derivePda inject red→green", async () => {
    const live = requireSvmCommercialActive(SOLANA_NS);
    const standStack: SvmCommercialActiveStack = {
      ...live,
      fixedPriceConsignment: STAND_FP_PROGRAM,
    };
    const registry: CommercialRegistry = { [SOLANA_NS]: standStack };
    const account = svmActiveAccountFromAddress(live.deployer);
    const base = {
      account,
      chainId: SOLANA_NS,
      tokenId,
      denominationKind: DENOMINATION_KIND.Asset,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
      price: 1_000_000n,
      registry,
    };

    const redFetch = await fetchPassportConfigFor(
      standStack,
      [sourceRow(STAND_FP_PROGRAM, "fp-ans")],
      deriveSvmPda,
    );
    const red = await planOpenFixedPriceConsignment({
      ...base,
      fetchAccountData: redFetch,
    });
    assert.equal(red.ok, false, "registry gate must refuse stand program id");
    if (!red.ok) {
      assert.equal(red.cause, "pda_failed");
      assert.match(red.detail, /unregistered_program/);
    }

    const fetchAccountData = await fetchPassportConfigFor(
      standStack,
      [sourceRow(STAND_FP_PROGRAM, "fp-ans")],
      deriveSvmPdaForProgram,
    );
    const green = await planOpenFixedPriceConsignment({
      ...base,
      derivePda: deriveSvmPdaForProgram,
      fetchAccountData,
    });
    assert.equal(green.ok, true, JSON.stringify(green));
    if (!green.ok || green.vm !== "svm") return;
    assert.equal(green.plan.programId, STAND_FP_PROGRAM);
    assert.equal(green.plan.accounts.length, 14);
    assert.equal(green.plan.data[0], 7);
  });

  for (const n of [1, 2, 3] as const) {
    it(`SVM plan lists ${n} registry-ordered may answers by position`, async () => {
      const ns = commercialSvmNamespaceIds()[0]!;
      const stack = requireSvmCommercialActive(ns);
      const extras = [
        stack.ascendingConsignment!,
        stack.karProPass,
      ];
      const sourceSpecs = [
        { programId: stack.fixedPriceConsignment!, prefix: "fp-ans" },
        ...extras.slice(0, n - 1).map((programId, i) => ({
          programId,
          prefix: `src-${i + 1}`,
        })),
      ];
      const fetchAccountData = await fetchPassportConfigFor(
        stack,
        sourceSpecs.map((s) => sourceRow(s.programId, s.prefix)),
        deriveSvmPda,
      );
      const planned = await planOpenFixedPriceConsignment({
        account: svmActiveAccountFromAddress(stack.deployer),
        chainId: Number(stack.namespace),
        tokenId,
        denominationKind: DENOMINATION_KIND.Asset,
        currencyCode: ZERO_CURRENCY_CODE,
        settlementAsset: ZERO_ADDRESS,
        price: 2_000_000n,
        fetchAccountData,
      });
      assert.equal(planned.ok, true, JSON.stringify(planned));
      if (!planned.ok || planned.vm !== "svm") return;

      const expected = await deriveMayAnswerAccounts({
        tokenId,
        intent: ENCUMBRANCE_INTENT.OpenConsignment,
        sources: sourceSpecs.map((s) => decodedSource(s.programId, s.prefix)),
        derivePda: deriveSvmPda,
      });
      assert.equal(expected.ok, true, JSON.stringify(expected));
      if (!expected.ok) return;

      assert.equal(planned.plan.accounts.length, 13 + n);
      for (let i = 0; i < n; i++) {
        assert.equal(planned.plan.accounts[6 + i]!.address, expected.answers[i]);
        assert.equal(planned.plan.accounts[6 + i]!.role, AccountRole.READONLY);
      }

      const tokenBytes = tokenIdToBytes32(tokenId);
      const fpPrefix = new TextEncoder().encode("fp-ans");
      const seller = stack.deployer;
      const named = async (
        recipe: string,
        programId: string,
        seeds?: Record<string, Uint8Array | number>,
      ) => {
        const pda = await deriveSvmPda({ recipe, programId, seeds });
        assert.equal(pda.ok, true, JSON.stringify(pda));
        if (!pda.ok) throw new Error(JSON.stringify(pda));
        return pda.address;
      };
      const full = [
        seller,
        await named("kargain-consignment-base/config", stack.fixedPriceConsignment!),
        await named(
          "kargain-consignment-base/passport_binding",
          stack.fixedPriceConsignment!,
        ),
        await named("kar-passport/config", stack.karPassport),
        await named("kar-passport/asset", stack.karPassport, {
          token_id: tokenBytes,
        }),
        await named("kargain-bonded-challenge/challenge", stack.karPassport, {
          subject_id: tokenBytes,
        }),
        ...expected.answers,
        await named("kargain-consignment-base/consignment", stack.fixedPriceConsignment!, {
          token_id: tokenBytes,
        }),
        await named(
          "kargain-consignment-base/custody_authority",
          stack.fixedPriceConsignment!,
        ),
        systemProgramId(),
        seller,
        mplCoreProgramId(),
        await named("kargain-encumbrance/answer", stack.fixedPriceConsignment!, {
          seed_prefix: fpPrefix,
          token_id: tokenBytes,
          intent: ENCUMBRANCE_INTENT.LeaveChain,
        }),
        await named("kargain-encumbrance/answer", stack.fixedPriceConsignment!, {
          seed_prefix: fpPrefix,
          token_id: tokenBytes,
          intent: ENCUMBRANCE_INTENT.OpenConsignment,
        }),
      ];
      assert.deepEqual(
        planned.plan.accounts.map((meta) => meta.address),
        full,
      );

      const dropped = [
        ...full.slice(0, 6),
        ...expected.answers.slice(0, -1),
        ...full.slice(6 + n),
      ];
      assert.notDeepEqual(
        planned.plan.accounts.map((meta) => meta.address),
        dropped,
        "dropped source must change the full account list",
      );
      if (n >= 2) {
        const swappedAnswers = [...expected.answers];
        const first = swappedAnswers[0]!;
        swappedAnswers[0] = swappedAnswers[1]!;
        swappedAnswers[1] = first;
        const swapped = [
          ...full.slice(0, 6),
          ...swappedAnswers,
          ...full.slice(6 + n),
        ];
        assert.notDeepEqual(
          planned.plan.accounts.map((meta) => meta.address),
          swapped,
        );
      }
      const wrongIntent = await deriveMayAnswerAccounts({
        tokenId,
        intent: ENCUMBRANCE_INTENT.LeaveChain,
        sources: sourceSpecs.map((s) => decodedSource(s.programId, s.prefix)),
        derivePda: deriveSvmPda,
      });
      assert.equal(wrongIntent.ok, true);
      if (!wrongIntent.ok) return;
      const wrongIntentList = [
        ...full.slice(0, 6),
        ...wrongIntent.answers,
        ...full.slice(6 + n),
      ];
      assert.notDeepEqual(
        planned.plan.accounts.map((meta) => meta.address),
        wrongIntentList,
      );
    });
  }

  it("permission simulation and open produce the same may answers", async () => {
    const ns = commercialSvmNamespaceIds()[0]!;
    const stack = requireSvmCommercialActive(ns);
    const sourceSpecs = [
      { programId: stack.fixedPriceConsignment!, prefix: "fp-ans" },
      { programId: stack.ascendingConsignment!, prefix: "asc-ans" },
    ];
    const sources = sourceSpecs.map((s) => decodedSource(s.programId, s.prefix));

    let capturedWire: string | null = null;
    const simulated = await simulatePassportMay({
      stack,
      tokenId,
      intent: ENCUMBRANCE_INTENT.OpenConsignment,
      feePayer: stack.deployer,
      sources,
      rpcUrl: "http://127.0.0.1:8899",
      postRpc: (async (_url: string, method: string, params?: unknown) => {
        if (method === "getLatestBlockhash") {
          return {
            value: {
              blockhash: MOCK_BLOCKHASH,
              lastValidBlockHeight: 1,
            },
          };
        }
        if (method === "simulateTransaction") {
          capturedWire = (params as [string])[0] ?? null;
          return { value: { err: null } };
        }
        throw new Error(`unexpected method ${method}`);
      }) as typeof import("@/lib/svm/solana-json-rpc").postSolanaJsonRpc,
    });
    assert.equal(simulated.ok, true, JSON.stringify(simulated));
    assert.ok(capturedWire, "simulateTransaction wire missing");
    const tx = getTransactionDecoder().decode(
      Buffer.from(capturedWire, "base64"),
    );
    const compiled = getCompiledTransactionMessageDecoder().decode(
      tx.messageBytes,
    );
    const decompiled = decompileTransactionMessage(compiled);
    const ix = decompiled.instructions[0];
    assert.ok(ix?.accounts, "May instruction accounts missing");
    const simulatedAnswers = ix!.accounts!.slice(3).map((meta) => meta.address);

    const fetchAccountData = await fetchPassportConfigFor(
      stack,
      sourceSpecs.map((s) => sourceRow(s.programId, s.prefix)),
      deriveSvmPda,
    );
    const planned = await planOpenFixedPriceConsignment({
      account: svmActiveAccountFromAddress(stack.deployer),
      chainId: Number(stack.namespace),
      tokenId,
      denominationKind: DENOMINATION_KIND.Asset,
      currencyCode: ZERO_CURRENCY_CODE,
      settlementAsset: ZERO_ADDRESS,
      price: 2_000_000n,
      fetchAccountData,
    });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    if (!planned.ok || planned.vm !== "svm") return;
    assert.deepEqual(
      planned.plan.accounts.slice(6, 8).map((m) => m.address),
      simulatedAnswers,
    );
  });

  it("2000040168 chrome: disconnected / wrong_vm / available (observed)", () => {
    const ns = SOLANA_NS;
    const cap = "fixed_price_open_direct" as const;

    const disconnected = txWriteAvailabilityForCapability(
      DISCONNECTED_ACCOUNT,
      cap,
      ns,
    );
    assert.equal(disconnected.available, false);
    if (!disconnected.available) {
      assert.equal(disconnected.cause, "disconnected");
      assert.equal(
        txWriteRefusalTitle(disconnected, SELL_DISCONNECTED_TITLE),
        SELL_DISCONNECTED_TITLE,
      );
      assert.equal(
        txWriteRefusalTitle(disconnected, EDIT_DISCONNECTED_TITLE),
        EDIT_DISCONNECTED_TITLE,
      );
      assert.equal(
        txWriteRefusalMessage(disconnected),
        "Connect a wallet to send this transaction.",
      );
    }

    const liveEvm = requireSvmCommercialActive(ns);
    const wrongVm = txWriteAvailabilityForCapability(
      {
        status: "connected",
        vm: "evm",
        address: "0x0000000000000000000000000000000000000001",
        namespace: liveEvm.namespace,
        chainId: 84532,
      },
      cap,
      ns,
    );
    assert.equal(wrongVm.available, false);
    if (!wrongVm.available) {
      assert.equal(wrongVm.cause, "wrong_vm");
      if (wrongVm.cause === "wrong_vm") {
        assert.equal(wrongVm.wanted, "svm");
        assert.equal(
          txWriteRefusalTitle(wrongVm, SELL_DISCONNECTED_TITLE),
          wrongVmActionCopy("svm"),
        );
        assert.equal(
          txWriteRefusalMessage(wrongVm),
          "Connect a Solana wallet to act on this network",
        );
      }
    }

    const available = txWriteAvailabilityForCapability(
      svmActiveAccountFromAddress(liveEvm.deployer),
      cap,
      ns,
    );
    assert.equal(available.available, true);
    if (available.available) {
      assert.equal(available.vm, "svm");
      assert.equal(available.namespace, ns);
    }

    // Panels consume the same chrome owners (source pin).
    assert.match(sellSource(), /TxWriteRefusal/);
    assert.match(editSource(), /TxWriteRefusal/);
    assert.match(sellSource(), /Connect your wallet to list or authorize a sale/);
    assert.match(editSource(), /Connect wallet to manage this listing/);
  });

  it("owner is on VM allowlist; panels stay blind", () => {
    assert.ok(
      (VM_BRANCH_ALLOWLIST as readonly string[]).includes(OWNER_REL),
      "owner must be allowlisted for vm fork",
    );
    assert.equal(vmBranchViolationInSource(editSource()), false);
    assert.equal(vmBranchViolationInSource(sellSource()), false);
    assert.equal(vmBranchViolationInSource(ownerSource()), true); // has vm fork by design
  });

  it("hook is thin port wiring only", () => {
    const hook = readFileSync(path.join(ROOT, HOOK_REL), "utf8");
    assert.match(hook, /executeOpenFixedPriceConsignment/);
    assert.match(hook, /createSvmSignAndSendPort/);
    assert.doesNotMatch(hook, /encodeSvmInstruction/);
    assert.doesNotMatch(hook, /deriveSvmPda/);
  });

  it("product scan: commerce open owner is the sole openDirect functionName site in lib/commerce", () => {
    const scan = scanProductSources((rel, source) => {
      if (!rel.startsWith("lib/commerce/")) return false;
      if (rel === OWNER_REL) return false;
      if (/functionName:\s*["']openDirect["']/.test(source)) {
        return `parallel openDirect in ${rel}`;
      }
      return false;
    });
    assertCleanProductScan(scan);
  });
});
