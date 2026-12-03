import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  bundleAndSignData,
  createData,
  DataItem,
} from "@dha-team/arbundles/web";
import { generateKeyPair, signBytes } from "@solana/kit";
import { bytesToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Wallet } from "@wallet-standard/base";

import {
  createEvmDataItemSigner,
  createMemoryDataItemPublicKeyStore,
  createSvmDataItemSigner,
  createThrowawayDataItemSigner,
  dataItemSignerRefusalMessage,
  publicKeyDerivesAddress,
} from "@/lib/storage/data-item-signers";

const EOA = async () => ({ ok: true as const, kind: "eoa" as const });

function evmArgs(account = privateKeyToAccount(generatePrivateKey())) {
  let prompts = 0;
  return {
    account,
    prompts: () => prompts,
    args: {
      address: account.address,
      namespace: 84532,
      readAccountKind: EOA as never,
      publicKeyStore: createMemoryDataItemPublicKeyStore(),
      signMessage: async ({ message }: { message: { raw: Uint8Array } }) => {
        prompts += 1;
        return account.signMessage({ message });
      },
    },
  };
}

describe("data-item-signers", () => {
  it("EVM: a signed item verifies and the recovered key derives the address", async () => {
    const { account, args } = evmArgs();
    const built = await createEvmDataItemSigner(args);
    assert.equal(built.ok, true);
    if (!built.ok) return;

    assert.equal(built.signer.signatureType, 3);
    assert.equal(
      publicKeyDerivesAddress(
        bytesToHex(built.signer.publicKey),
        account.address,
      ),
      true,
    );

    const item = createData(new TextEncoder().encode("{}"), built.signer, {
      tags: [{ name: "Content-Type", value: "application/json" }],
    });
    await item.sign(built.signer);
    assert.equal(await DataItem.verify(item.getRaw()), true);
  });

  it("EVM: the public key is cached per address — one probe prompt, then none", async () => {
    const ctx = evmArgs();
    const first = await createEvmDataItemSigner(ctx.args);
    assert.equal(first.ok, true);
    assert.equal(ctx.prompts(), 1);

    const second = await createEvmDataItemSigner(ctx.args);
    assert.equal(second.ok, true);
    assert.equal(ctx.prompts(), 1, "cached key must not prompt again");
    if (!first.ok || !second.ok) return;
    assert.equal(
      bytesToHex(second.signer.publicKey),
      bytesToHex(first.signer.publicKey),
    );
  });

  it("EVM: a cached key that does not derive the address is ignored", async () => {
    const ctx = evmArgs();
    const other = privateKeyToAccount(generatePrivateKey());
    const probe = await createEvmDataItemSigner(evmArgs(other).args);
    assert.equal(probe.ok, true);
    if (!probe.ok) return;
    ctx.args.publicKeyStore.set(
      ctx.account.address,
      bytesToHex(probe.signer.publicKey),
    );
    const built = await createEvmDataItemSigner(ctx.args);
    assert.equal(built.ok, true);
    assert.equal(ctx.prompts(), 1, "bad cache entry forces a fresh recovery");
  });

  it("EVM: a wallet that signs for another address is refused", async () => {
    const claimed = privateKeyToAccount(generatePrivateKey());
    const actual = privateKeyToAccount(generatePrivateKey());
    const built = await createEvmDataItemSigner({
      address: claimed.address,
      namespace: 84532,
      readAccountKind: EOA as never,
      publicKeyStore: createMemoryDataItemPublicKeyStore(),
      signMessage: ({ message }) => actual.signMessage({ message }),
    });
    assert.deepEqual(built, { ok: false, cause: "public_key_mismatch" });
  });

  it("EVM: contract wallets are refused before any prompt", async () => {
    let prompts = 0;
    const account = privateKeyToAccount(generatePrivateKey());
    const built = await createEvmDataItemSigner({
      address: account.address,
      namespace: 84532,
      readAccountKind: (async () => ({
        ok: true,
        kind: "contract",
      })) as never,
      publicKeyStore: createMemoryDataItemPublicKeyStore(),
      signMessage: async () => {
        prompts += 1;
        return "0x";
      },
    });
    assert.deepEqual(built, { ok: false, cause: "contract_wallet" });
    assert.equal(prompts, 0);
  });

  it("EVM: an unreadable account kind is refused by name", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const built = await createEvmDataItemSigner({
      address: account.address,
      namespace: 84532,
      readAccountKind: (async () => ({
        ok: false,
        cause: "read_failed",
      })) as never,
      publicKeyStore: createMemoryDataItemPublicKeyStore(),
      signMessage: async () => "0x",
    });
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.cause, "account_kind_unreadable");
  });

  it("Solana: a type-4 item verifies", async () => {
    const pair = await generateKeyPair();
    const rawPub = new Uint8Array(
      await crypto.subtle.exportKey("raw", pair.publicKey),
    );
    const address = "SoLanaAddr1111111111111111111111111111111111";
    const wallet = {
      name: "test",
      accounts: [{ address, publicKey: rawPub }],
      features: {
        "solana:signMessage": {
          signMessage: async (input: { message: Uint8Array }) => [
            {
              signedMessage: input.message,
              signature: await signBytes(pair.privateKey, input.message),
            },
          ],
        },
      },
    } as unknown as Wallet;

    const built = createSvmDataItemSigner({ wallet, address });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.equal(built.signer.signatureType, 4);

    const item = createData(new TextEncoder().encode("evidence"), built.signer, {
      tags: [{ name: "Content-Type", value: "text/plain" }],
    });
    await item.sign(built.signer);
    assert.equal(await DataItem.verify(item.getRaw()), true);
  });

  it("Solana: a wallet without signMessage is refused by name", () => {
    const address = "SoLanaAddr1111111111111111111111111111111111";
    const wallet = {
      name: "no-sign-message",
      accounts: [{ address, publicKey: new Uint8Array(32) }],
      features: {},
    } as unknown as Wallet;
    const built = createSvmDataItemSigner({ wallet, address });
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.cause, "wallet_cannot_sign_message");
  });

  it("Solana: an address the wallet does not hold is refused", () => {
    const wallet = {
      name: "w",
      accounts: [],
      features: {},
    } as unknown as Wallet;
    const built = createSvmDataItemSigner({ wallet, address: "missing" });
    assert.deepEqual(built, { ok: false, cause: "no_connected_account" });
  });

  it("throwaway: signs inner items that verify inside a user-signed bundle", async () => {
    const throwaway = await createThrowawayDataItemSigner();
    assert.equal(throwaway.ok, true);
    if (!throwaway.ok) return;
    const { signer, dispose } = throwaway.value;
    assert.equal(signer.signatureType, 2);

    const inner = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])].map(
      (data) =>
        createData(data, signer, {
          tags: [{ name: "Content-Type", value: "image/jpeg" }],
        }),
    );
    const bundle = await bundleAndSignData(inner, signer);
    for (const d of inner) {
      assert.equal(d.id.length, 43);
    }
    assert.notEqual(inner[0]!.id, inner[1]!.id);

    const { account, args } = evmArgs();
    const user = await createEvmDataItemSigner(args);
    assert.equal(user.ok, true);
    if (!user.ok) return;
    const outer = createData(bundle.getRaw(), user.signer, {
      tags: [
        { name: "Bundle-Format", value: "binary" },
        { name: "Bundle-Version", value: "2.0.0" },
      ],
    });
    await outer.sign(user.signer);
    assert.equal(await DataItem.verify(outer.getRaw()), true);
    assert.equal(
      publicKeyDerivesAddress(bytesToHex(user.signer.publicKey), account.address),
      true,
    );

    dispose();
    await assert.rejects(() => signer.sign(new Uint8Array([9])));
  });

  it("every cause has a sentence", () => {
    for (const cause of [
      "no_connected_account",
      "wallet_cannot_sign_message",
      "wallet_returned_bad_signature",
      "contract_wallet",
      "account_kind_unreadable",
      "public_key_mismatch",
      "throwaway_unavailable",
    ] as const) {
      assert.ok(dataItemSignerRefusalMessage(cause).length > 0);
    }
  });
});
