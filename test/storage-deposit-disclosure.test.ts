import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { StorageDepositDisclosure } from "@/lib/storage/storage-deposit";
import { storageDepositDisclosureView } from "@/lib/storage/storage-deposit-ports";
import { commercialActive } from "@/lib/web3/commercial-active";
import { formatNativeAmountLabeled } from "@/lib/web3/native-amount";
import { shortAddress } from "@/lib/web3/wallet-display";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HOOK = "hooks/use-storage-deposit-ports.ts";
const DIALOG = "components/storage/storage-deposit-disclosure-dialog.tsx";
const CALL_SITES = [
  "components/passport/create-passport-wizard.tsx",
  "components/passport/edit-passport-wizard.tsx",
  "components/passport/passport-actions-panel.tsx",
  "components/kar-pro/kar-pro-join-form.tsx",
  "components/kar-pro/kar-pro-profile-section.tsx",
] as const;

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

const stack = commercialActive(84532);
if (stack == null) throw new Error("Base Sepolia must be a registry row");

const DISCLOSURE: StorageDepositDisclosure = {
  serviceId: "turbo-ardrive",
  vm: "evm",
  namespace: 84532,
  token: "base-eth",
  payer: "0x00000000000000000000000000000000000000aa",
  recipient: "0x00000000000000000000000000000000000000bb",
  amountBaseUnits: 1_500_000_000_000_000n,
  shortfallWinc: 1n,
  creditHeldByService: true,
  refundable: false,
};

describe("storage deposit disclosure copy", () => {
  const view = storageDepositDisclosureView(DISCLOSURE, stack);

  it("formats the amount in the native unit", () => {
    assert.equal(
      view.amount,
      formatNativeAmountLabeled(DISCLOSURE.amountBaseUnits, stack.nativeUnit),
    );
    assert.ok(view.amount.length > 0);
  });

  it("names the Turbo recipient and its address", () => {
    assert.match(view.recipientLabel, /Turbo/);
    assert.equal(view.recipientAddress, DISCLOSURE.recipient);
    assert.equal(view.recipientShort, shortAddress(DISCLOSURE.recipient));
  });

  it("names who holds the credit: Turbo, under the payer's address", () => {
    assert.match(view.holderLabel, /held by Turbo/i);
    assert.equal(view.payerAddress, DISCLOSURE.payer);
    assert.equal(view.payerShort, shortAddress(DISCLOSURE.payer));
    assert.match(view.holderNote, /Turbo holds the credit/i);
  });

  it("says credits are not refundable", () => {
    assert.match(view.refundNote, /not refundable/i);
  });
});

describe("storage deposit disclosure dialog wiring", () => {
  it("the ports hook no longer uses window.confirm", () => {
    const src = read(HOOK);
    assert.equal(/window\.confirm|\bconfirm\(/.test(src), false);
    assert.equal(/storageDepositDisclosureCopy/.test(src), false);
  });

  it("approveDeposit is a deferred promise resolved by the dialog", () => {
    const src = read(HOOK);
    assert.match(src, /new Promise<boolean>/);
    assert.match(src, /onConfirm: \(\) => settle\(true\)/);
    assert.match(src, /onCancel: \(\) => settle\(false\)/);
    assert.match(src, /if \(!open\) settle\(false\)/);
  });

  it("the dialog is a Radix Dialog with structured fields and mono amount", () => {
    const src = read(DIALOG);
    assert.match(src, /from\s+["']@\/components\/ui\/dialog["']/);
    assert.match(src, /storageDepositDisclosureView/);
    assert.match(src, /font-mono tabular-nums/);
    assert.equal(/window\.confirm|shadow-/.test(src), false);
    assert.equal(/font-semibold|font-bold/.test(src), false);
  });

  it("every ports-hook caller mounts the dialog from the hook's disclosure state", () => {
    for (const rel of CALL_SITES) {
      const src = read(rel);
      assert.match(
        src,
        /from\s+["']@\/components\/storage\/storage-deposit-disclosure-dialog["']/,
        `${rel} must import the disclosure dialog`,
      );
      assert.match(
        src,
        /<StorageDepositDisclosureDialog\s+\{\.\.\.depositDisclosure\}\s*\/>/,
        `${rel} must mount the disclosure dialog`,
      );
      assert.match(
        src,
        /disclosure:\s*depositDisclosure/,
        `${rel} must take disclosure state from useStorageDepositPorts`,
      );
    }
  });

  it("no other caller of the ports hook exists without a dialog", () => {
    const callers: string[] = [];
    for (const dir of ["components", "app", "hooks"]) {
      const walk = (d: string): void => {
        for (const e of fs.readdirSync(path.join(ROOT, d), {
          withFileTypes: true,
        })) {
          const rel = `${d}/${e.name}`;
          if (e.isDirectory()) walk(rel);
          else if (
            /\.tsx?$/.test(e.name) &&
            rel !== HOOK &&
            /useStorageDepositPorts\(/.test(read(rel))
          ) {
            callers.push(rel);
          }
        }
      };
      walk(dir);
    }
    assert.deepEqual([...callers].sort(), [...CALL_SITES].sort());
  });

  it("a constructed caller without the dialog is red", () => {
    const dirty =
      "const { ports } = useStorageDepositPorts(svmWallet);\nreturn <div />;\n";
    assert.equal(/<StorageDepositDisclosureDialog/.test(dirty), false);
  });
});
