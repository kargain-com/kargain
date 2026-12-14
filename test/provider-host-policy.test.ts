/**
 * Provider host policy: every concrete endpoint literal in product TypeScript,
 * workflow YAML and tracked shell matches one registry base and sits in that
 * base's owner, a recorded co-holder, or the shrink-only debt set.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  matchProviderBase,
  PROVIDER_HOST_DEBT,
  PROVIDERS,
  providerOwnerFiles,
} from "../lib/architecture/providers.ts";
import {
  listHostPolicyFiles,
  scanRepository,
  scanSourceText,
  scanTextLines,
  urlHeadsInText,
  type UrlHit,
} from "./provider-host-scan.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type DebtPair = { file: string; base: string };

const key = (p: DebtPair): string => `${p.file} ⇒ ${p.base}`;

/** Defects of a scan against the registry and the recorded debt, on plain data. */
export function hostDefects(
  hits: readonly UrlHit[],
  debt: readonly DebtPair[],
): string[] {
  const defects: string[] = [];
  const candidates = new Map<string, DebtPair>();
  for (const hit of hits) {
    const entry = matchProviderBase(hit.url);
    if (entry == null || entry.base == null) {
      defects.push(`unregistered endpoint ${hit.url} in ${hit.file}`);
      continue;
    }
    if (providerOwnerFiles(entry).includes(hit.file)) continue;
    candidates.set(key({ file: hit.file, base: entry.base }), {
      file: hit.file,
      base: entry.base,
    });
  }
  const recorded = new Set<string>();
  for (const pair of debt) {
    const k = key(pair);
    if (recorded.has(k)) defects.push(`duplicate debt entry ${k}`);
    recorded.add(k);
    if (!PROVIDERS.some((p) => p.base === pair.base)) {
      defects.push(`debt names an unregistered base: ${k}`);
    }
  }
  for (const [k, pair] of candidates) {
    if (!recorded.has(k)) {
      defects.push(
        `${pair.file} holds ${pair.base} outside its owner and is not recorded debt`,
      );
    }
  }
  for (const k of recorded) {
    if (!candidates.has(k)) {
      defects.push(`debt entry ${k} is no longer present in code: delete it`);
    }
  }
  return defects;
}

const liveHits = scanRepository(ROOT);

describe("provider host policy — live repository", () => {
  it("the scan reads a non-empty set of files and finds the known holders", () => {
    assert.ok(listHostPolicyFiles(ROOT).length > 200, "scanned files");
    assert.ok(liveHits.length > 30, "scanned endpoint literals");
    for (const probe of [
      ["lib/storage/storage-service-rows.ts", "https://upload.ardrive.io"],
      ["lib/geo/photon-config.ts", "https://photon.komoot.io"],
      ["lib/architecture/agave-pin.ts", "https://github.com/anza-xyz/agave/"],
      [".github/workflows/ci.yml", "https://github.com/gitleaks/gitleaks"],
    ] as const) {
      assert.ok(
        liveHits.some((h) => h.file === probe[0] && h.url.startsWith(probe[1])),
        `${probe[0]} holds ${probe[1]}`,
      );
    }
  });

  it("every literal matches one registry base and sits in its owner or in recorded debt", () => {
    assert.deepEqual(hostDefects(liveHits, PROVIDER_HOST_DEBT), []);
  });

  it("no loopback address is registered", () => {
    for (const p of PROVIDERS) {
      assert.ok(
        p.base == null || !/\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(p.base),
        p.id,
      );
    }
  });
});

describe("provider host policy — planted negatives are red", () => {
  it("a literal outside its owner", () => {
    const planted = scanSourceText(
      "components/planted.tsx",
      'export const u = "https://photon.komoot.io/api";',
    );
    assert.equal(planted.length, 1);
    const defects = hostDefects([...liveHits, ...planted], PROVIDER_HOST_DEBT);
    assert.deepEqual(defects, [
      "components/planted.tsx holds https://photon.komoot.io outside its owner and is not recorded debt",
    ]);
  });

  it("an unregistered endpoint", () => {
    const planted = scanSourceText(
      "lib/planted.ts",
      "export const u = `https://unregistered.example/v1`;",
    );
    const defects = hostDefects([...liveHits, ...planted], PROVIDER_HOST_DEBT);
    assert.deepEqual(defects, [
      "unregistered endpoint https://unregistered.example/v1 in lib/planted.ts",
    ]);
  });

  it("a new debt entry: a network literal in a new file", () => {
    const planted: UrlHit[] = [
      { file: "scripts/planted-network.ts", url: "https://sepolia.base.org" },
    ];
    const defects = hostDefects([...liveHits, ...planted], PROVIDER_HOST_DEBT);
    assert.deepEqual(defects, [
      "scripts/planted-network.ts holds https://sepolia.base.org outside its owner and is not recorded debt",
    ]);
  });

  it("a recorded debt entry that is gone from the code", () => {
    const stale = {
      file: "scripts/planted-gone.ts",
      base: "https://sepolia.base.org",
    };
    const defects = hostDefects(liveHits, [...PROVIDER_HOST_DEBT, stale]);
    assert.deepEqual(defects, [
      `debt entry ${key(stale)} is no longer present in code: delete it`,
    ]);
  });

  it("debt that names an unregistered base, and a duplicate", () => {
    const first = PROVIDER_HOST_DEBT[0]!;
    const defects = hostDefects(liveHits, [
      ...PROVIDER_HOST_DEBT,
      first,
      { file: "lib/x.ts", base: "https://nowhere.example" },
    ]);
    assert.ok(defects.some((d) => d.startsWith("duplicate debt entry")));
    assert.ok(defects.some((d) => d.startsWith("debt names an unregistered base")));
  });

  it("an empty scan is not green: the measurement can fail", () => {
    const defects = hostDefects([], PROVIDER_HOST_DEBT);
    assert.equal(defects.length, PROVIDER_HOST_DEBT.length);
  });
});

describe("provider host scanner", () => {
  it("reads string, template and template-head literals; ignores comments", () => {
    const src = [
      '// https://comment.example/a',
      '/* https://block.example/b */',
      'const a = "https://a.example/x?y=1";',
      "const b = `https://b.example/y`;",
      "const c = `https://github.com/anza-xyz/agave/releases/download/v${v}/x.tar.bz2`;",
      "const d = `https://${host}/z`;",
      'const e = "https://";',
      'const f = "http://localhost:3000/a";',
      'const g = "ws://127.0.0.1:8545";',
      "const h = `https://api.${tld}/x`;",
    ].join("\n");
    const urls = scanSourceText("lib/x.ts", src).map((h) => h.url);
    assert.deepEqual(urls, [
      "https://a.example/x",
      "https://b.example/y",
      "https://github.com/anza-xyz/agave/releases/download/v",
    ]);
  });

  it("reads YAML and shell text without full-line comments; loopback exempt", () => {
    const yaml = [
      "# https://commented.example/a",
      "run: curl -fsSL https://c.example/d -o x # https://trailing.example",
      "url: http://127.0.0.1:8545",
    ].join("\n");
    assert.deepEqual(
      scanTextLines("a.yml", yaml).map((h) => h.url),
      ["https://c.example/d"],
    );
  });

  it("a registered base only matches on a path boundary", () => {
    assert.deepEqual(urlHeadsInText("https://arweave.net/abc", false), [
      "https://arweave.net/abc",
    ]);
    assert.equal(matchProviderBase("https://arweave.net.evil.example/x"), undefined);
  });
});
