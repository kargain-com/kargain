/**
 * ADR 0026 §d — commercial SVM programs and the shared crates they link load,
 * bind, and create state only through kargain-account-load.
 *
 * Record types come from state.manifest.json. Scanned crates come from the
 * dependency closure of the six commercial programs. In-memory plants only.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "svm/crates/kargain-account-load");
const MANIFEST = path.join(ROOT, "svm/crates/kargain-ix-wire/state.manifest.json");
const SVM = path.join(ROOT, "svm");

const PROGRAM_NAMES = [
  "kar-passport",
  "kar-gateway",
  "kar-pro-staking",
  "kar-pro-pass",
  "kar-fixed-price",
  "kar-ascending",
] as const;

const IX_DECODE =
  /\b(?:PassportIx|GatewayIx|StakingIx|PassIx|FixedPriceIx|AscendingIx|LzReceiveParams)::try_from_slice\b/;
const STATE_TRY = /\b([A-Z][A-Za-z0-9]+)::try_from_slice\b/g;
const STATE_DESER = /\b([A-Z][A-Za-z0-9]+)::deserialize\b/g;
const HELPER_DECODE =
  /\b(?:decode_exact|decode_padded|decode_space|try_from_slice_unchecked)\b/;
const CREATE = /system_instruction::create_account\s*\(/;
const CORE_READ = /(?:mpl_core::)?(?:Asset|BaseAssetV1)::from_bytes\s*\(/;
const TOKEN_READ =
  /SPL_TOKEN_ACCOUNT_AMOUNT_OFFSET|token_account_amount_bytes|fn spl_token_account_amount\b/;

function collectRs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "target" || ent.name === "node_modules") continue;
        walk(p);
      } else if (ent.name.endsWith(".rs")) {
        out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}

/** Drop `#[cfg(test)]` modules so host fixtures may decode records. */
export function stripCfgTestModules(src: string): string {
  const marker = "#[cfg(test)]";
  let out = "";
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf(marker, i);
    if (at < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, at);
    const brace = src.indexOf("{", at);
    if (brace < 0) {
      break;
    }
    let depth = 0;
    let j = brace;
    for (; j < src.length; j++) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    i = j;
  }
  return out;
}

function cargoDependencyNames(tomlPath: string): string[] {
  const text = fs.readFileSync(tomlPath, "utf8");
  const names: string[] = [];
  let inDeps = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.startsWith("[")) {
      inDeps = t === "[dependencies]";
      continue;
    }
    if (!inDeps || t === "" || t.startsWith("#")) continue;
    const m = t.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (m) names.push(m[1]!);
  }
  return names;
}

function crateDir(name: string): string | null {
  const asCrate = path.join(SVM, "crates", name);
  if (fs.existsSync(path.join(asCrate, "Cargo.toml"))) return asCrate;
  const asProgram = path.join(SVM, "programs", name);
  if (fs.existsSync(path.join(asProgram, "Cargo.toml"))) return asProgram;
  return null;
}

function isStandMockOrHarness(dir: string): boolean {
  const base = path.basename(dir);
  return (
    base.startsWith("mock-") ||
    base === "money-harness" ||
    base === "consignment-harness"
  );
}

/** Six programs plus every workspace crate they link, excluding the load owner. */
export function scannedCrateDirs(): string[] {
  const seen = new Set<string>();
  const queue = PROGRAM_NAMES.map((n) => path.join(SVM, "programs", n));
  while (queue.length > 0) {
    const dir = queue.pop()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    const toml = path.join(dir, "Cargo.toml");
    if (!fs.existsSync(toml)) continue;
    for (const dep of cargoDependencyNames(toml)) {
      const resolved = crateDir(dep);
      if (resolved != null) queue.push(resolved);
    }
  }
  return [...seen]
    .filter((d) => path.resolve(d) !== path.resolve(OWNER))
    .sort();
}

export function recordIdsFromManifest(manifestPath = MANIFEST): string[] {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    layouts: { id: string }[];
  };
  return manifest.layouts.map((l) => l.id);
}

function recordNamesFromManifest(ids: readonly string[]): Set<string> {
  return new Set(ids.map((id) => id.split("/")[1]!));
}

export function scanDecodeHits(src: string, recordNames: ReadonlySet<string>): string[] {
  const body = stripCfgTestModules(src);
  const hits: string[] = [];
  for (const line of body.split("\n")) {
    if (IX_DECODE.test(line)) continue;
    if (line.trim().startsWith("//")) continue;
    STATE_TRY.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = STATE_TRY.exec(line)) !== null) {
      if (recordNames.has(m[1]!)) hits.push(line.trim());
    }
    STATE_DESER.lastIndex = 0;
    while ((m = STATE_DESER.exec(line)) !== null) {
      if (recordNames.has(m[1]!)) hits.push(line.trim());
    }
    if (HELPER_DECODE.test(line)) hits.push(line.trim());
  }
  return hits;
}

export function scanCreateHits(src: string): string[] {
  return stripCfgTestModules(src)
    .split("\n")
    .filter((l) => CREATE.test(l) && !l.trim().startsWith("//"))
    .map((l) => l.trim());
}

export function scanCoreHits(src: string): string[] {
  return stripCfgTestModules(src)
    .split("\n")
    .filter((l) => CORE_READ.test(l) && !l.trim().startsWith("//"))
    .map((l) => l.trim());
}

export function scanTokenHits(src: string): string[] {
  return stripCfgTestModules(src)
    .split("\n")
    .filter((l) => TOKEN_READ.test(l) && !l.trim().startsWith("//"))
    .map((l) => l.trim());
}

/** Structs that carry a discriminator are program-owned records. */
export function recordStructsInSource(src: string): string[] {
  const body = stripCfgTestModules(src);
  const names: string[] = [];
  const re = /pub struct ([A-Z][A-Za-z0-9]+) \{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (/\bdiscriminator\s*:/.test(m[2]!)) names.push(m[1]!);
  }
  return names;
}

export function recordsMissingFromManifest(
  ids: readonly string[],
  sources: readonly { path: string; src: string }[],
): string[] {
  const named = recordNamesFromManifest(ids);
  const missing: string[] = [];
  for (const { path: p, src } of sources) {
    for (const name of recordStructsInSource(src)) {
      if (!named.has(name)) missing.push(`${p}: ${name}`);
    }
  }
  return missing;
}

function liveSources(): { path: string; src: string }[] {
  const files: string[] = [];
  for (const d of scannedCrateDirs()) files.push(...collectRs(d));
  return files.map((p) => ({ path: p, src: fs.readFileSync(p, "utf8") }));
}

function commercialSources(): { path: string; src: string }[] {
  const files: string[] = [];
  for (const d of scannedCrateDirs()) {
    if (isStandMockOrHarness(d)) continue;
    files.push(...collectRs(d));
  }
  return files.map((p) => ({ path: p, src: fs.readFileSync(p, "utf8") }));
}

describe("svm-account-load-policy", () => {
  it("state.manifest.json names every record the six programs own", () => {
    const ids = recordIdsFromManifest();
    const missing = recordsMissingFromManifest(ids, commercialSources());
    assert.deepEqual(missing, [], missing.join("\n"));
    assert.ok(ids.length > 0, "manifest is empty");
  });

  it("scanned crates come from the six programs' dependencies", () => {
    const dirs = scannedCrateDirs();
    for (const name of PROGRAM_NAMES) {
      assert.ok(
        dirs.some((d) => d.endsWith(`programs/${name}`)),
        `missing program ${name}`,
      );
    }
    assert.ok(
      dirs.some((d) => d.endsWith("crates/kargain-consignment-base")),
      "consignment-base is linked",
    );
    assert.ok(
      dirs.some((d) => d.endsWith("crates/kargain-encumbrance")),
      "encumbrance is linked",
    );
    assert.equal(
      dirs.some((d) => d.endsWith("crates/kargain-account-load")),
      false,
      "the owner is not scanned as an outside crate",
    );
  });

  it("live scan: no decode, create, Core read, or token read outside the owner", () => {
    const names = recordNamesFromManifest(recordIdsFromManifest());
    const problems: string[] = [];
    for (const { path: p, src } of liveSources()) {
      for (const hit of scanDecodeHits(src, names)) {
        problems.push(`${p}: decode ${hit}`);
      }
    }
    for (const { path: p, src } of commercialSources()) {
      for (const hit of scanCreateHits(src)) {
        problems.push(`${p}: create ${hit}`);
      }
      for (const hit of scanCoreHits(src)) {
        problems.push(`${p}: core ${hit}`);
      }
      for (const hit of scanTokenHits(src)) {
        problems.push(`${p}: token ${hit}`);
      }
    }
    assert.deepEqual(problems, [], problems.join("\n"));
    const owner = fs.readFileSync(path.join(OWNER, "src/lib.rs"), "utf8");
    const plugin = fs.readFileSync(path.join(OWNER, "src/core_plugin.rs"), "utf8");
    assert.ok(owner.includes("T::try_from_slice"));
    assert.ok(owner.includes("system_instruction::create_account"));
    assert.ok(owner.includes("BaseAssetV1::from_bytes"));
    assert.equal(plugin.includes("Asset::from_bytes"), false);
    assert.ok(plugin.includes("PluginRegistryV1Safe::from_bytes"));
    assert.ok(owner.includes("fn token_account_amount"));
    assert.equal(owner.includes("pub fn decode_exact"), false);
    assert.equal(owner.includes("pub fn decode_padded"), false);
    assert.equal(owner.includes("pub fn decode_space"), false);
  });

  it("plant: try_from_slice in a program is red then green", () => {
    const names = recordNamesFromManifest(recordIdsFromManifest());
    const dirty = `let cfg = CommerceConfig::try_from_slice(&data)?;`;
    const clean = `let cfg = kargain_account_load::load::<CommerceConfig>(...)?;`;
    assert.ok(scanDecodeHits(dirty, names).length > 0, "planted program decode must be red");
    assert.equal(scanDecodeHits(clean, names).length, 0);
  });

  it("plant: deserialize in a program is red then green", () => {
    const names = recordNamesFromManifest(recordIdsFromManifest());
    const dirty = `let cfg = CommerceConfig::deserialize(&mut cursor)?;`;
    const clean = `let cfg = kargain_account_load::load::<CommerceConfig>(...)?;`;
    assert.ok(scanDecodeHits(dirty, names).length > 0, "planted deserialize must be red");
    assert.equal(scanDecodeHits(clean, names).length, 0);
  });

  it("plant: helper decoder in a program is red then green", () => {
    const names = recordNamesFromManifest(recordIdsFromManifest());
    const dirty = `let cfg = decode_exact::<CommerceConfig>(&data)?;`;
    const clean = `let cfg = kargain_account_load::load::<CommerceConfig>(...)?;`;
    assert.ok(scanDecodeHits(dirty, names).length > 0, "planted helper decode must be red");
    assert.equal(scanDecodeHits(clean, names).length, 0);
  });

  it("plant: state decode in a shared crate is red then green", () => {
    const names = recordNamesFromManifest(recordIdsFromManifest());
    const dirty = `let b = PassportBinding::try_from_slice(&data[..PassportBinding::SPACE])?;`;
    const clean = `kargain_account_load::load_or_absent_space::<PassportBinding>(...)`;
    assert.ok(scanDecodeHits(dirty, names).length > 0, "planted shared-crate decode must be red");
    assert.equal(scanDecodeHits(clean, names).length, 0);
  });

  it("plant: account created outside the owner is red then green", () => {
    const dirty = `invoke_signed(&system_instruction::create_account(payer, acc, l, s, pid), ...)?;`;
    const clean = `kargain_account_load::create_pda(program_id, payer, acc, system, space, derived, seeds)?;`;
    assert.ok(scanCreateHits(dirty).length > 0, "planted create must be red");
    assert.equal(scanCreateHits(clean).length, 0);
  });

  it("plant: Core asset read outside the owner is red then green", () => {
    const dirty = `let parsed = mpl_core::Asset::from_bytes(&data)?;`;
    const clean = `kargain_account_load::core_asset_owner(asset)?;`;
    assert.ok(scanCoreHits(dirty).length > 0, "planted Core read must be red");
    assert.equal(scanCoreHits(clean).length, 0);
  });

  it("plant: token account read outside the owner is red then green", () => {
    const dirty = `const SPL_TOKEN_ACCOUNT_AMOUNT_OFFSET: usize = 64;`;
    const clean = `kargain_account_load::token_account_amount(ata)?;`;
    assert.ok(scanTokenHits(dirty).length > 0, "planted token read must be red");
    assert.equal(scanTokenHits(clean).length, 0);
  });

  it("plant: record missing from the manifest is red then green", () => {
    const ids = recordIdsFromManifest();
    const planted = ids.filter((id) => id !== "kar-pro-pass/PassMeta");
    const sources = [
      {
        path: "svm/programs/kar-pro-pass/src/state.rs",
        src: fs.readFileSync(
          path.join(ROOT, "svm/programs/kar-pro-pass/src/state.rs"),
          "utf8",
        ),
      },
    ];
    const red = recordsMissingFromManifest(planted, sources);
    assert.ok(
      red.some((row) => row.includes("PassMeta")),
      `planted missing PassMeta must be red, got ${red.join("; ")}`,
    );
    assert.deepEqual(recordsMissingFromManifest(ids, sources), []);
  });
});
