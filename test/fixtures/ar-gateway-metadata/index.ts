/**
 * Recorded Arweave gateway answers for the ADR 0020 metadata-capture harness.
 *
 * Provenance (2026-12-10 / 2026-12-11):
 * - Live keyless GET `{gateway}/raw/{id}` with redirect hops (manual follow;
 *   stop if a hop leaves the gateway host / subdomains over https).
 * - Live POST `{gateway}/graphql` for signature header fields.
 * - Gateways: ar-io.dev, turbo-gateway.com, arweave.net.
 * - Ids from #101 measurements: type-3 `2Z3INhBsgBNz-…`, product type-3
 *   `7ASSbbwfn_…`, type-4 `71FhXqg7Rjcs…` / `zxCpqypXXE9p…`, plus a never-existed id.
 * - `RQBkdruZKv3…` (2026-12-11): ar-io.dev sandbox passport #13 on 84532;
 *   GraphQL `signatureType: null`, `data.size` string `"1007"`; `/raw` 1007 bytes;
 *   no redirects. Sandbox purges ~3 days after 11 Dec 2026.
 * - `constructed__ario-type3-broken-header.json`: constructed (not recorded)
 *   defect class from #101 (signature UTF-8 is header-fragment text;
 *   sha256(signature) !== id). Live ar-io GraphQL returned HTTP 504 during
 *   recording; owner/tags taken from the turbo capture of the same id.
 * - `harness-passport-type{3,4}.*` / `harness-passport-novin.*`: deterministic
 *   ANS-104 items minted in-repo for capture/product checks (passport JSON the
 *   product parser accepts). Not live gateway captures.
 *
 * See catalog.json for per-gateway status/bytes. No CI suite reaches a live gateway.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));

export const AR_GATEWAY_FIXTURE_DIR = DIR;

/** ADR §c header fields — stand-local; no signatureType / data.size. */
export type SignatureHeader = {
  id: string;
  signature: string;
  anchor: string | null;
  recipient: string;
  tags: Array<{ name: string; value: string }>;
  owner: { key: string };
};

export const RECORDED_IDS = {
  type3Both: "2Z3INhBsgBNz-T11vUFmeFW1KhPz_FLSJgwPm0VfOMw",
  type3Product: "7ASSbbwfn_gftcCWEaaIxSjh7Xd_yT63ZA7nWBE_Xjc",
  type3Sandbox84532: "RQBkdruZKv3GeCq9h9F9Xhn_u-hdYbgtlYk-nfzOtmc",
  type4Ario: "71FhXqg7RjcsMtrSZhq7IRCMgA4P7Bvu-c2RuH6wOFk",
  type4Turbo: "zxCpqypXXE9peuHUkOSvhO_w8DpK0TugL5OqHuemhjM",
  nonexistent: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
} as const;

export const GATEWAY_BASES = [
  "https://ar-io.dev",
  "https://turbo-gateway.com",
  "https://arweave.net",
] as const;

export type GatewayBase = (typeof GATEWAY_BASES)[number];

export type GraphQlFixture = {
  status: number;
  body: {
    data?: {
      transaction?: Record<string, unknown> | null;
    };
    parseError?: boolean;
    text?: string;
    errors?: unknown;
  };
  provenance?: Record<string, unknown>;
};

export type HopsFixture = {
  hops: Array<{ url: string; status: number; location: string | null }>;
  finalUrl: string;
  status: number;
  headers: Record<string, string>;
};

function hostKey(base: string): string {
  return base.replace(/^https:\/\//, "").replace(/\./g, "_");
}

function slug(id: string): string {
  return id.slice(0, 12);
}

export function readCatalog(): {
  recordedAt: string;
  gateways: string[];
  items: unknown[];
} {
  return JSON.parse(readFileSync(join(DIR, "catalog.json"), "utf8"));
}

export function readRawBytes(gateway: GatewayBase, id: string): Buffer {
  return readFileSync(
    join(DIR, `${hostKey(gateway)}__${slug(id)}__raw.bin`),
  );
}

export function readHops(gateway: GatewayBase, id: string): HopsFixture {
  return JSON.parse(
    readFileSync(
      join(DIR, `${hostKey(gateway)}__${slug(id)}__hops.json`),
      "utf8",
    ),
  );
}

export function readGraphql(gateway: GatewayBase, id: string): GraphQlFixture {
  return JSON.parse(
    readFileSync(
      join(DIR, `${hostKey(gateway)}__${slug(id)}__graphql.json`),
      "utf8",
    ),
  );
}

/** Constructed broken header — never a live gateway recording. */
export function readConstructedBrokenHeader(): GraphQlFixture {
  return JSON.parse(
    readFileSync(
      join(DIR, "constructed__ario-type3-broken-header.json"),
      "utf8",
    ),
  );
}

export function readHarnessPassport(
  kind: "type3" | "type4" | "novin",
): { id: string; payload: Buffer; header: GraphQlFixture } {
  const stem =
    kind === "novin"
      ? "harness-passport-novin"
      : `harness-passport-${kind}`;
  const header = JSON.parse(
    readFileSync(join(DIR, `${stem}.header.json`), "utf8"),
  ) as GraphQlFixture;
  const payload = readFileSync(join(DIR, `${stem}.payload.bin`));
  const id = (header.body.data?.transaction as { id?: string } | null | undefined)
    ?.id;
  if (id == null) throw new Error(`harness fixture ${stem} missing id`);
  return { id, payload, header };
}

/**
 * ADR header fields from a GraphQL transaction object (drops signatureType / size).
 */
export function signatureHeaderFromGraphqlTx(
  tx: Record<string, unknown>,
): SignatureHeader | null {
  if (typeof tx.id !== "string") return null;
  if (typeof tx.signature !== "string") return null;
  if (tx.anchor != null && typeof tx.anchor !== "string") return null;
  if (typeof tx.recipient !== "string") return null;
  if (tx.owner == null || typeof tx.owner !== "object" || Array.isArray(tx.owner)) {
    return null;
  }
  const ownerKey = (tx.owner as { key?: unknown }).key;
  if (typeof ownerKey !== "string") return null;
  if (!Array.isArray(tx.tags)) return null;
  const tags: Array<{ name: string; value: string }> = [];
  for (const t of tx.tags) {
    if (t == null || typeof t !== "object") return null;
    const name = (t as { name?: unknown }).name;
    const value = (t as { value?: unknown }).value;
    if (typeof name !== "string" || typeof value !== "string") return null;
    tags.push({ name, value });
  }
  return {
    id: tx.id,
    signature: tx.signature,
    anchor: typeof tx.anchor === "string" ? tx.anchor : null,
    recipient: tx.recipient,
    tags,
    owner: { key: ownerKey },
  };
}
