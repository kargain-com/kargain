/**
 * Provider registry policy: the executable registry and
 * docs/engineering/providers.md carry one id set; every entry has a canary or a
 * recorded reason; owners exist; the choke-points are registered.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { ARCHITECTURAL_CHOKEPOINTS } from "../lib/architecture/chokepoints.ts";
import {
  GITLEAKS_LINUX_X64_SHA256,
  GITLEAKS_VERSION,
} from "../lib/architecture/gitleaks-pin.ts";
import {
  matchProviderBase,
  PROVIDER_CANARY_IDS,
  PROVIDER_IDS,
  PROVIDERS,
  providerById,
  providerOwnerFiles,
  type ProviderEntry,
} from "../lib/architecture/providers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = path.join(ROOT, "docs/engineering/providers.md");

/** Admission checklist, verbatim from issue #104. */
const ADMISSION_CHECKLIST = [
  "Speaks an open protocol, so a second operator can replace it without changing data or contracts.",
  "Kargain holds no funds or keys in the flow. The user pays the provider directly, or the call is free (SPEC §I.7–I.8).",
  "Has an independent alternative or a self-hostable implementation. Record which.",
  "Exposes machine-readable status or pricing that a canary can check.",
  "Has a testnet or sandbox with the same API.",
  "Integrity can be checked on our side: content address, signature, Merkle root or chain id.",
  "Data and privacy terms are acceptable for an EU operator.",
] as const;

type DocRow = { id: string; cells: string[] };

/** Rows of the registry table: first cell is the backticked provider id. */
export function parseProviderDocRows(markdown: string): DocRow[] {
  const rows: DocRow[] = [];
  for (const line of markdown.split("\n")) {
    const m = /^\|\s*`([a-z0-9-]+)`\s*\|(.*)\|\s*$/.exec(line);
    if (m == null) continue;
    rows.push({
      id: m[1]!,
      cells: m[2]!.split("|").map((c) => c.trim()),
    });
  }
  return rows;
}

/** Defects of a registry against the doc ids, on plain data (plantable). */
export function registryDefects(
  entries: readonly ProviderEntry[],
  docIds: readonly string[],
  fileExists: (rel: string) => boolean,
): string[] {
  const defects: string[] = [];
  const ids = entries.map((e) => e.id);
  for (const id of new Set(ids)) {
    if (ids.filter((i) => i === id).length > 1) defects.push(`duplicate id ${id}`);
  }
  for (const id of ids) {
    if (!docIds.includes(id)) defects.push(`id ${id} missing in providers.md`);
  }
  for (const id of docIds) {
    if (!ids.includes(id)) defects.push(`providers.md row ${id} not in registry`);
  }
  const bases = entries.flatMap((e) => (e.base == null ? [] : [e.base]));
  for (const base of new Set(bases)) {
    if (bases.filter((b) => b === base).length > 1) {
      defects.push(`duplicate base ${base}`);
    }
  }
  for (const e of entries) {
    if (e.canary == null) {
      if ((e.noCanaryReason ?? "").trim().length === 0) {
        defects.push(`${e.id}: no canary and no noCanaryReason`);
      }
    } else {
      if (!(PROVIDER_CANARY_IDS as readonly string[]).includes(e.canary)) {
        defects.push(`${e.id}: unknown canary ${e.canary}`);
      }
      if (e.noCanaryReason != null) {
        defects.push(`${e.id}: has a canary and a noCanaryReason`);
      }
    }
    if (e.base != null && !/^(https?|wss?):\/\/[^/?#\s]+(\/[^?#\s]*[^/?#\s])?$/.test(e.base)) {
      defects.push(`${e.id}: base ${e.base} is not an origin or origin+path prefix`);
    }
    for (const file of providerOwnerFiles(e)) {
      if (!fileExists(file)) defects.push(`${e.id}: owner file ${file} does not exist`);
    }
  }
  return defects;
}

const docMarkdown = fs.readFileSync(DOC, "utf8");
const docRows = parseProviderDocRows(docMarkdown);
const exists = (rel: string): boolean => fs.existsSync(path.join(ROOT, rel));

describe("provider registry ↔ docs/engineering/providers.md", () => {
  it("registry ids equal the document's ids, and the live registry is defect-free", () => {
    assert.ok(docRows.length > 0, "the document table must not be empty");
    assert.deepEqual(
      registryDefects(PROVIDERS, docRows.map((r) => r.id), exists),
      [],
    );
    assert.deepEqual(
      [...PROVIDER_IDS].sort(),
      docRows.map((r) => r.id).sort(),
    );
  });

  it("each row names the registry owner and canary", () => {
    for (const row of docRows) {
      const entry = providerById(row.id);
      assert.ok(entry, `${row.id} is in the registry`);
      // Columns after the id: role, protocol, owner, failure, alternatives, exit, status, canary.
      assert.equal(row.cells.length, 8, `${row.id}: eight columns after the id`);
      const owner = row.cells[2]!;
      const canary = row.cells[7]!;
      assert.ok(
        owner.includes(entry.ownerModule),
        `${row.id}: owner cell names ${entry.ownerModule}`,
      );
      if (entry.canary == null) {
        assert.ok(
          canary.startsWith("None") || entry.coveredBy != null,
          `${row.id}: canary cell starts with None or names its covering check`,
        );
      } else {
        assert.ok(
          canary.includes(`\`${entry.canary}\``),
          `${row.id}: canary cell names ${entry.canary}`,
        );
      }
      if (entry.coveredBy != null) {
        assert.ok(canary.includes(entry.coveredBy), `${row.id}: names ${entry.coveredBy}`);
      }
    }
  });

  it("every canary id is used by an entry; every entry has a canary or a reason", () => {
    const used = new Set(PROVIDERS.flatMap((p) => (p.canary == null ? [] : [p.canary])));
    for (const id of PROVIDER_CANARY_IDS) {
      assert.ok(used.has(id), `canary ${id} has no registry entry`);
    }
    for (const p of PROVIDERS) {
      assert.ok(p.canary != null || (p.noCanaryReason ?? "").length > 0, p.id);
    }
  });

  it("the Vincent rows link the commons document and record the exit plan", () => {
    for (const id of ["vincent-irys-gateway", "vincent-irys-graphql"]) {
      const row = docRows.find((r) => r.id === id);
      assert.ok(row, id);
      const text = row.cells.join(" ");
      assert.ok(text.includes("../architecture/vincent-commons.md"), id);
      assert.ok(
        text.includes("Republish the epoch to Arweave through Turbo, then edit the single descriptor"),
        id,
      );
    }
  });

  it("the document carries the admission checklist verbatim and is linked from the README", () => {
    for (const item of ADMISSION_CHECKLIST) {
      assert.ok(docMarkdown.includes(`- ${item}`), `checklist item: ${item}`);
    }
    const readme = fs.readFileSync(path.join(ROOT, "docs/engineering/README.md"), "utf8");
    assert.ok(readme.includes("(./providers.md)"));
  });

  it("matchProviderBase takes the longest base on a path boundary", () => {
    assert.equal(matchProviderBase("https://github.com/kargain-com/kargain/security/advisories/new")?.id, "kargain-repository");
    assert.equal(matchProviderBase("https://github.com/kargain-com/kips")?.id, "kargain-kips");
    assert.equal(matchProviderBase("https://github.com/kargain-com/kargain-other"), undefined);
    assert.equal(matchProviderBase("https://sepolia.basescan.org/tx/")?.id, "explorer-basescan-sepolia");
    assert.equal(matchProviderBase("https://sepolia.base.org")?.id, "rpc-base-sepolia-official");
    assert.equal(matchProviderBase("https://unregistered.example"), undefined);
  });

  it("the gitleaks pin equals the workflow co-holder", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    assert.ok(ci.includes(`GITLEAKS_VERSION: "${GITLEAKS_VERSION}"`));
    assert.ok(ci.includes(`GITLEAKS_SHA256: "${GITLEAKS_LINUX_X64_SHA256}"`));
  });
});

describe("provider registry policy — planted defects are red", () => {
  const base: ProviderEntry = {
    id: "planted",
    base: "https://planted.example",
    ownerModule: "lib/architecture/providers.ts",
    class: "provider",
    canary: null,
    noCanaryReason: "planted",
  };

  it("an entry with neither canary nor reason", () => {
    const defects = registryDefects(
      [{ ...base, noCanaryReason: undefined }],
      ["planted"],
      exists,
    );
    assert.ok(defects.some((d) => d.includes("no canary and no noCanaryReason")));
  });

  it("an id missing in the document, and a document row missing in the registry", () => {
    const defects = registryDefects([base], ["other"], exists);
    assert.ok(defects.some((d) => d.includes("missing in providers.md")));
    assert.ok(defects.some((d) => d.includes("not in registry")));
  });

  it("a duplicate base, a malformed base, an unknown canary and a missing owner", () => {
    const defects = registryDefects(
      [
        base,
        { ...base, id: "second" },
        { ...base, id: "bad", base: "planted.example/", ownerModule: "lib/missing.ts" },
        {
          ...base,
          id: "canary",
          base: "https://other.example",
          canary: "nope" as never,
          noCanaryReason: undefined,
        },
      ],
      ["planted", "second", "bad", "canary"],
      exists,
    );
    assert.ok(defects.some((d) => d.startsWith("duplicate base")));
    assert.ok(defects.some((d) => d.includes("not an origin")));
    assert.ok(defects.some((d) => d.includes("does not exist")));
    assert.ok(defects.some((d) => d.includes("unknown canary")));
  });
});

describe("provider choke-points", () => {
  it("provider-registry and provider-host-policy are registered with existing guards", () => {
    for (const id of ["provider-registry", "provider-host-policy"]) {
      const cp = ARCHITECTURAL_CHOKEPOINTS.find((c) => c.id === id);
      assert.ok(cp, `${id} is a registered choke-point`);
      assert.ok(cp.guardTests.length > 0);
      for (const guard of cp.guardTests) {
        assert.ok(exists(`test/${guard}`), `test/${guard} exists`);
      }
    }
    const registry = ARCHITECTURAL_CHOKEPOINTS.find((c) => c.id === "provider-registry")!;
    assert.ok(registry.guardTests.includes("provider-registry-policy.test.ts"));
    assert.ok(registry.guardTests.includes("provider-canary-verdicts.test.ts"));
    const host = ARCHITECTURAL_CHOKEPOINTS.find((c) => c.id === "provider-host-policy")!;
    assert.ok(host.guardTests.includes("provider-host-policy.test.ts"));
  });
});
