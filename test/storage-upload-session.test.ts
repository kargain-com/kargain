/**
 * resolveStorageUploadSession + signer-handle refusals + call-site door for
 * the Turbo storage upload owner.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  isStorageUploadRefusal,
  resolveStorageUploadSession,
  runStorageUploadJob,
  storageUploadCauseCopy,
  StorageUploadRefusal,
} from "@/lib/storage/storage-upload";
import { storageUploadPlanRefusalMessage } from "@/lib/storage/storage-upload-plan";
import type { StorageDepositPorts } from "@/lib/storage/storage-deposit";
import type { ActiveAccount } from "@/lib/web3/active-account";
import { mintKargainNamespace } from "@/lib/web3/kargain-namespace";
import type { Wallet } from "@wallet-standard/base";
import { FIXTURE_SVM_STACK } from "./fixtures/commercial-svm-stack";

/** Minimal Wallet Standard fixture — satisfies the owner type without casts. */
function fixtureWallet(overrides?: Partial<Wallet>): Wallet {
  return {
    version: "1.0.0",
    name: "Fake",
    icon: "data:image/svg+xml;base64,",
    chains: ["solana:devnet"],
    accounts: [],
    features: {},
    ...overrides,
  };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EVM: ActiveAccount = {
  status: "connected",
  vm: "evm",
  address: "0x0000000000000000000000000000000000000001",
  namespace: mintKargainNamespace(84532),
  chainId: 84532,
};

const SVM: ActiveAccount = {
  status: "connected",
  vm: "svm",
  address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
};

const STORAGE_CALL_SITES = [
  "components/passport/create-passport-wizard.tsx",
  "components/passport/edit-passport-wizard.tsx",
  "components/passport/passport-actions-panel.tsx",
  "components/kar-pro/kar-pro-join-form.tsx",
  "components/kar-pro/kar-pro-profile-section.tsx",
] as const;

const depositPorts: StorageDepositPorts = {};

// The SVM plan needs an RPC url (read at plan time from the environment).
const RPC_ENV = "NEXT_PUBLIC_SOLANA_RPC_URL";
let prevRpc: string | undefined;

before(() => {
  prevRpc = process.env[RPC_ENV];
  if (prevRpc == null || prevRpc.length === 0) {
    process.env[RPC_ENV] = "https://api.devnet.solana.com";
  }
});

after(() => {
  if (prevRpc === undefined) delete process.env[RPC_ENV];
  else process.env[RPC_ENV] = prevRpc;
});

function refusalOf(run: () => unknown): StorageUploadRefusal {
  try {
    run();
  } catch (err) {
    assert.ok(isStorageUploadRefusal(err), "expected a named refusal");
    return err;
  }
  assert.fail("expected a refusal");
}

describe("resolveStorageUploadSession", () => {
  it("EVM session resolves the commercial stack and the plan without inventing an SVM chain id", () => {
    const evmSignMessage = async () => "0x" as const;
    const session = resolveStorageUploadSession({
      account: EVM,
      evmSignMessage,
      depositPorts,
    });
    assert.equal(session.stack.vm, "evm");
    assert.equal(Number(session.stack.namespace), 84532);
    assert.equal(session.account, EVM);
    assert.equal(session.evmSignMessage, evmSignMessage);
    assert.equal(session.depositPorts, depositPorts);
    assert.equal(typeof session.plan.paymentToken, "string");
  });

  it("SVM session resolves the live commercial namespace and keeps the wallet handle", () => {
    const wallet = fixtureWallet();
    const session = resolveStorageUploadSession({
      account: SVM,
      svmWallet: wallet,
      depositPorts,
    });
    assert.equal(session.stack.vm, "svm");
    assert.equal(
      Number(session.stack.namespace),
      Number(FIXTURE_SVM_STACK.namespace),
    );
    assert.equal(session.svmWallet, wallet);
  });

  it("EVM and SVM sessions pay in different tokens, chosen by the plan owner", () => {
    const evm = resolveStorageUploadSession({ account: EVM, depositPorts });
    const svm = resolveStorageUploadSession({ account: SVM, depositPorts });
    assert.notEqual(evm.plan.paymentToken, svm.plan.paymentToken);
  });

  it("disconnected refuses with wallet_not_connected", () => {
    const refusal = refusalOf(() =>
      resolveStorageUploadSession({
        account: { status: "disconnected" },
        depositPorts,
      }),
    );
    assert.equal(refusal.uploadCause, "wallet_not_connected");
    assert.match(
      storageUploadCauseCopy(refusal),
      /Connect your wallet to continue/,
    );
  });

  it("an SVM session without an RPC url refuses with no_rpc, never a silent default", () => {
    const held = process.env[RPC_ENV];
    delete process.env[RPC_ENV];
    try {
      const refusal = refusalOf(() =>
        resolveStorageUploadSession({ account: SVM, depositPorts }),
      );
      assert.equal(refusal.uploadCause, "plan_refused");
      assert.equal(refusal.planCause, "no_rpc");
    } finally {
      if (held !== undefined) process.env[RPC_ENV] = held;
    }
  });

  it("a namespace outside the commercial registry refuses with wrong_vm copy", () => {
    const orphan: ActiveAccount = {
      status: "connected",
      vm: "evm",
      address: "0x00000000000000000000000000000000000000aa",
      namespace: mintKargainNamespace(8453),
      chainId: 8453,
    };
    const refusal = refusalOf(() =>
      resolveStorageUploadSession({ account: orphan, depositPorts }),
    );
    assert.equal(refusal.uploadCause, "plan_refused");
    assert.equal(refusal.planCause, "wrong_vm");
    assert.equal(
      storageUploadCauseCopy(refusal),
      storageUploadPlanRefusalMessage("wrong_vm"),
    );
  });
});

describe("storage upload job refuses a session without a signer handle", () => {
  it("SVM without a wallet handle refuses by name before any post", async () => {
    const session = resolveStorageUploadSession({
      account: SVM,
      svmWallet: null,
      depositPorts,
    });
    await assert.rejects(
      () => runStorageUploadJob({ session, buildItems: () => [] }),
      (err: unknown) => {
        assert.ok(isStorageUploadRefusal(err));
        assert.equal(err.uploadCause, "signing_failed");
        assert.equal(err.signerCause, "no_connected_account");
        assert.match(
          storageUploadCauseCopy(err),
          /Connect your wallet to continue/,
        );
        return true;
      },
    );
  });

  it("EVM without a raw signMessage refuses by name before any post", async () => {
    const session = resolveStorageUploadSession({ account: EVM, depositPorts });
    await assert.rejects(
      () => runStorageUploadJob({ session, buildItems: () => [] }),
      (err: unknown) => {
        assert.ok(isStorageUploadRefusal(err));
        assert.equal(err.uploadCause, "signing_failed");
        assert.equal(err.signerCause, "wallet_cannot_sign_message");
        return true;
      },
    );
  });
});

describe("storage call-site door (no VM fork in wizards)", () => {
  const FORKS: readonly [RegExp, string][] = [
    [/account\.vm\s*===/, "fork on account.vm"],
    [/stack\.vm\s*===/, "fork on stack.vm"],
    [/\bpaymentToken\b/, "payment token chosen outside the plan owner"],
    [/\bgetWalletUploadProvider\b/, "removed Irys provider helper"],
    [/\bresolveIrysUploadSession\b/, "removed Irys session helper"],
    [/\buploadPassportToIrys\b/, "removed Irys upload helper"],
    [/irys/i, "Irys reference"],
  ];

  it("upload surfaces never fork on the VM or touch removed Irys helpers", () => {
    for (const rel of STORAGE_CALL_SITES) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      for (const [pattern, what] of FORKS) {
        assert.equal(pattern.test(src), false, `${rel}: ${what}`);
      }
    }
  });

  it("the passport upload module does not fork on the VM either", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "lib/passport/upload-passport-metadata.ts"),
      "utf8",
    );
    assert.equal(/\.vm\s*===/.test(src), false);
    assert.equal(/\bpaymentToken\b/.test(src), false);
  });

  it("a constructed wizard VM fork is red", () => {
    const dirty =
      'if (account.vm === "svm") { await uploadPassportToIrys({ svmWallet }); }\n';
    assert.equal(FORKS.filter(([p]) => p.test(dirty)).length >= 2, true);
  });
});
