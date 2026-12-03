import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bundleAndSignData,
  createData,
  DataItem,
} from "@dha-team/arbundles/web";
import { generateKeyPair, signBytes } from "@solana/kit";
import { bytesToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Wallet } from "@wallet-standard/base";

import * as signerModule from "@/lib/storage/data-item-signers";
import {
  createEvmDataItemSigner,
  createMemoryDataItemPublicKeyStore,
  createSvmDataItemSigner,
  createThrowawayDataItemSigner,
  dataItemSignerRefusalMessage,
  publicKeyDerivesAddress,
} from "@/lib/storage/data-item-signers";
import {
  createSvmSignMessagePort,
  SvmSignMessageAbsence,
  type SvmSignMessagePort,
} from "@/lib/web3/svm-sign-and-send-port";
import type { ReadAccountKindResult } from "@/lib/web3/wallet-account";

type ReadAccountKindFn = (
  chainId: number,
  address: `0x${string}`,
) => Promise<ReadAccountKindResult>;

const EOA: ReadAccountKindFn = async () => ({ ok: true, kind: "eoa" });
const CONTRACT: ReadAccountKindFn = async () => ({
  ok: true,
  kind: "contract",
});
const UNREADABLE: ReadAccountKindFn = async () => ({
  ok: false,
  cause: "read_failed",
});

function evmArgs(account = privateKeyToAccount(generatePrivateKey())) {
  let prompts = 0;
  return {
    account,
    prompts: () => prompts,
    args: {
      address: account.address,
      namespace: 84532,
      readAccountKind: EOA,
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
      readAccountKind: EOA,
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
      readAccountKind: CONTRACT,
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
      readAccountKind: UNREADABLE,
      publicKeyStore: createMemoryDataItemPublicKeyStore(),
      signMessage: async () => "0x",
    });
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.cause, "account_kind_unreadable");
  });

  it("Solana: a type-4 item verifies over a bound signMessage port", async () => {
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

    const bound = createSvmSignMessagePort(wallet, address);
    assert.equal(bound.ok, true);
    if (!bound.ok) return;
    const built = createSvmDataItemSigner(bound.port);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.equal(built.signer.signatureType, 4);

    const item = createData(new TextEncoder().encode("evidence"), built.signer, {
      tags: [{ name: "Content-Type", value: "text/plain" }],
    });
    await item.sign(built.signer);
    assert.equal(await DataItem.verify(item.getRaw()), true);
  });

  it("Solana: a wallet without signMessage is refused by the port owner", () => {
    const address = "SoLanaAddr1111111111111111111111111111111111";
    const wallet = {
      name: "no-sign-message",
      accounts: [{ address, publicKey: new Uint8Array(32) }],
      features: {},
    } as unknown as Wallet;
    const bound = createSvmSignMessagePort(wallet, address);
    assert.equal(bound.ok, false);
    if (!bound.ok) assert.equal(bound.cause, "wallet_cannot_sign_message");
  });

  it("Solana: an address the wallet does not hold is refused by the port owner", () => {
    const wallet = {
      name: "w",
      accounts: [],
      features: {},
    } as unknown as Wallet;
    const bound = createSvmSignMessagePort(wallet, "missing");
    assert.equal(bound.ok, false);
    if (!bound.ok) assert.equal(bound.cause, "no_connected_account");
  });

  it("Solana: a bad signature length from the port is refused at sign time", async () => {
    const port: SvmSignMessagePort = {
      publicKey: new Uint8Array(32),
      signMessage: async () => new Uint8Array(16),
    };
    const built = createSvmDataItemSigner(port);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    await assert.rejects(
      async () => {
        await built.signer.sign(new Uint8Array([1, 2, 3]));
      },
      (err: unknown) =>
        err instanceof Error && err.name === "DataItemSignerRefusal",
    );
  });

  it("Solana: port absence (no signature) is named, not an empty invented signature", async () => {
    const port: SvmSignMessagePort = {
      publicKey: new Uint8Array(32),
      signMessage: async () => {
        throw new SvmSignMessageAbsence(
          "Wallet test returned no signature for solana:signMessage",
        );
      },
    };
    const built = createSvmDataItemSigner(port);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    await assert.rejects(
      async () => {
        await built.signer.sign(new Uint8Array([1, 2, 3]));
      },
      (err: unknown) =>
        err instanceof Error &&
        err.name === "DataItemSignerRefusal" &&
        /returned no signature/.test(err.message),
    );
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
    await assert.rejects(async () => {
      await signer.sign(new Uint8Array([9]));
    });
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

// ------------------------------------------------- throwaway key policy

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function readCode(rel: string): string {
  return stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
}

/** Source of the named top-level function, from its signature to the next top-level `}`. */
function functionBody(code: string, signature: string): string {
  const start = code.indexOf(signature);
  assert.notEqual(start, -1, `${signature} must exist`);
  const end = code.indexOf("\n}\n", start);
  assert.notEqual(end, -1);
  return code.slice(start, end + 3);
}

const LEAK_SINKS: readonly [RegExp, string][] = [
  [/\blocalStorage\b/, "localStorage"],
  [/\bsessionStorage\b/, "sessionStorage"],
  [/\bindexedDB\b/, "indexedDB"],
  [/\.setItem\(/, "setItem"],
  [/\bconsole\./, "console"],
  [/\bfetch\(/, "fetch"],
  [/\bpostMessage\(/, "postMessage"],
  [/\bsendBeacon\(/, "sendBeacon"],
  [/exportKey\(\s*["'](?:pkcs8|jwk)["']/, "private key export"],
];

describe("throwaway key policy (ADR 0017 Decision 3)", () => {
  it("the key is unreachable once the bundle is built: dispose nulls it and signing is refused", async () => {
    const created = await createThrowawayDataItemSigner();
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const { signer, dispose } = created.value;
    const held = signer as unknown as { privateKey: CryptoKey | null };

    assert.ok(held.privateKey != null, "key exists while signing");
    const key = held.privateKey;
    const inner = [new Uint8Array([1]), new Uint8Array([2])].map((data) =>
      createData(data, signer, { tags: [] }),
    );
    const bundle = await bundleAndSignData(inner, signer);
    assert.ok(bundle.getRaw().byteLength > 0);

    dispose();
    assert.equal(held.privateKey, null, "private key field is null after dispose");
    await assert.rejects(
      async () => {
        await signer.sign(new Uint8Array([9]));
      },
      (err: unknown) =>
        err instanceof Error &&
        (err as { signerCause?: string }).signerCause ===
          "throwaway_unavailable",
    );

    // The key was never extractable, so no copy could have been taken.
    assert.equal(key.extractable, false);
    await assert.rejects(() => crypto.subtle.exportKey("pkcs8", key));
  });

  it("dispose is idempotent", async () => {
    const created = await createThrowawayDataItemSigner();
    assert.equal(created.ok, true);
    if (!created.ok) return;
    created.value.dispose();
    created.value.dispose();
  });

  it("the public surface exposes the signer and dispose only, never key material", async () => {
    const created = await createThrowawayDataItemSigner();
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.deepEqual(Object.keys(created.value).sort(), ["dispose", "signer"]);

    // A CryptoKey serializes as `{}`: serializing the signer carries no secret.
    const serialized = JSON.stringify(created.value.signer);
    assert.equal(/"d"\s*:/.test(serialized), false);
    const parsed = JSON.parse(serialized) as { privateKey?: unknown };
    assert.deepEqual(parsed.privateKey ?? {}, {});

    assert.equal("ThrowawayEd25519Signer" in signerModule, false);
    for (const name of Object.keys(signerModule)) {
      assert.equal(/private/i.test(name), false, `export ${name} names a private key`);
    }
    created.value.dispose();
  });

  it("source: the throwaway path never writes, logs, or sends key material", () => {
    const signers = readCode("lib/storage/data-item-signers.ts");
    const throwaway = signers.slice(signers.indexOf("class ThrowawayEd25519Signer"));
    assert.ok(throwaway.length > 0, "throwaway section must exist");
    for (const [pattern, what] of LEAK_SINKS) {
      assert.equal(pattern.test(throwaway), false, `throwaway section uses ${what}`);
    }
    // The only field holding the key is private and typed nullable.
    assert.match(throwaway, /private privateKey: ThrowawayPrivateKey \| null;/);
    assert.match(throwaway, /this\.privateKey = null;/);

    const upload = readCode("lib/storage/storage-upload.ts");
    for (const [pattern, what] of LEAK_SINKS.filter(([, w]) => w !== "fetch")) {
      assert.equal(pattern.test(upload), false, `storage-upload.ts uses ${what}`);
    }
    const bundle = functionBody(upload, "async function signPhotoBundle(");
    for (const [pattern, what] of LEAK_SINKS) {
      assert.equal(pattern.test(bundle), false, `signPhotoBundle uses ${what}`);
    }
  });

  it("source: the upload job touches the throwaway only as signer and dispose, and never sends it", () => {
    const upload = readCode("lib/storage/storage-upload.ts");
    const uses = upload.match(/throwaway\.value\.\w+/g) ?? [];
    assert.ok(uses.length > 0);
    for (const use of uses) {
      assert.ok(
        use === "throwaway.value.signer" || use === "throwaway.value.dispose",
        `unexpected throwaway use: ${use}`,
      );
    }
    assert.equal(/privateKey/.test(upload), false);

    // Nothing the job posts or quotes carries the throwaway.
    const post = functionBody(upload, "async function postSignedItem(");
    assert.equal(/throwaway/i.test(post), false);
    assert.equal(/throwaway/i.test(functionBody(upload, "async function quoteSignedItem(")), false);
    const http = readCode("lib/storage/turbo-http.ts");
    assert.equal(/throwaway|privateKey/i.test(http), false);
  });

  it("source: every throwaway use sits in try with dispose in finally", () => {
    const upload = readCode("lib/storage/storage-upload.ts");
    const bundle = functionBody(upload, "async function signPhotoBundle(");
    const created = bundle.indexOf("createThrowawayDataItemSigner()");
    const tryAt = bundle.indexOf("try {", created);
    const finallyAt = bundle.indexOf("} finally {", tryAt);
    const disposeAt = bundle.indexOf("throwaway.value.dispose();", finallyAt);
    assert.ok(created !== -1 && tryAt > created, "try follows creation");
    assert.ok(finallyAt > tryAt, "finally follows try");
    assert.ok(disposeAt > finallyAt, "dispose runs in finally");
    const lastSignerUse = bundle.lastIndexOf("throwaway.value.signer");
    assert.ok(lastSignerUse < finallyAt, "no signer use after dispose");
    assert.equal(
      (upload.match(/createThrowawayDataItemSigner\(\)/g) ?? []).length,
      1,
      "one owner creates the throwaway",
    );
  });

  it("a constructed leak is red", () => {
    const dirty = "localStorage.setItem('k', JSON.stringify(throwaway.value));";
    assert.equal(LEAK_SINKS.filter(([p]) => p.test(dirty)).length >= 2, true);
  });
});
