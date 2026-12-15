/**
 * Shared VERIFIED-observation source for the Vincent Commons layer.
 *
 * One implementation of the Ponder `/passports?status=VERIFIED` pagination,
 * per-tokenUri metadata fetch, and observation building consumed by both
 * scripts/vincent-derive.ts (CLI) and app/actions/vincent-commons.ts (F-2
 * Commons queue).
 *
 * Default Ponder JSON uses uncached transport (CLI-safe). The Next product
 * path injects a tagged `"use cache"` reader. Metadata documents go through
 * the storage owner (`readMetadataDocument`).
 */
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";
import { parseMediaReference } from "@/lib/storage/media-reference";
import { readMetadataDocument } from "@/lib/storage/read-metadata-document";
import type { VincentObservation } from "@/lib/vincent-commons/derive-claims";
import {
  buildPassportListPath,
  ponderBaseUrl,
} from "@/lib/web3/ponder-fetch";
import { ponderTransportFetch } from "@/lib/web3/ponder-fetch-transport";

export type FetchJson = (url: string) => Promise<unknown>;

export type ReadMetadataDocumentFn = (
  uri: string,
  namespace: number,
) => Promise<string | null>;

type PonderPassportRow = {
  id: string;
  /** Commercial namespace of the passport row — selects the read gateway. */
  chainId: number;
  status: string;
  tokenUri: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  verifier?: string;
};

type PassportsPage = {
  passports: PonderPassportRow[];
  total: number;
};

export type CommonsMetadataFailure = { tokenId: string; reason: string };

export type CommonsObservationsResult = {
  observations: VincentObservation[];
  /** tokenId → verifier of record (lowercased) from the Ponder passport row. */
  verifierByTokenId: Record<string, string>;
  metadataFailures: CommonsMetadataFailure[];
};

export type FetchVerifiedObservationsOptions = {
  /** CLI override of Ponder origin; default `ponderBaseUrl()`. */
  ponderOrigin?: string;
  /**
   * Test/Next inject for Ponder JSON. Production CLI omit — default uses
   * uncached transport. Next Commons action injects tagged `"use cache"`.
   */
  fetchPonderJson?: FetchJson;
  /** Metadata document reader. Defaults to the storage owner. Tests inject. */
  readMetadataDocument?: ReadMetadataDocumentFn;
  pageLimit?: number;
  maxPages?: number;
  concurrency?: number;
};

async function defaultPonderJson(url: string): Promise<unknown> {
  const res = await ponderTransportFetch(url);
  if (!res.ok) {
    throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  }
  return res.json();
}

async function fetchVerifiedPassports(
  ponderOrigin: string,
  fetchPonderJson: FetchJson,
  pageLimit: number,
  maxPages: number,
): Promise<PonderPassportRow[]> {
  const origin = ponderOrigin.replace(/\/+$/, "");
  const rows: PonderPassportRow[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const path = buildPassportListPath({
      status: "VERIFIED",
      verifiedFirst: false,
      page,
      limit: pageLimit,
    });
    const body = (await fetchPonderJson(`${origin}${path}`)) as PassportsPage;
    rows.push(...body.passports);
    if (rows.length >= body.total || body.passports.length === 0) break;
  }
  return rows;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return results;
}

type ObservationOutcome =
  | { observation: VincentObservation }
  | { failure: CommonsMetadataFailure };

async function buildObservation(
  row: PonderPassportRow,
  readDocument: ReadMetadataDocumentFn,
): Promise<ObservationOutcome> {
  if (parseMediaReference(row.tokenUri, row.chainId).kind !== "arweave") {
    return { failure: { tokenId: row.id, reason: "unsupported-token-uri" } };
  }

  let text: string | null;
  try {
    text = await readDocument(row.tokenUri, row.chainId);
  } catch {
    return { failure: { tokenId: row.id, reason: "metadata-fetch-failed" } };
  }
  if (text == null) {
    return { failure: { tokenId: row.id, reason: "metadata-fetch-failed" } };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { failure: { tokenId: row.id, reason: "metadata-parse-failed" } };
  }

  const metadata = parseMetadataJson(json);
  if (!metadata) {
    return { failure: { tokenId: row.id, reason: "metadata-parse-failed" } };
  }

  return {
    observation: {
      tokenId: row.id,
      vin: metadata.vin || row.vin,
      year: metadata.year ?? row.year,
      make: metadata.make || row.make || undefined,
      model: metadata.model || row.model || undefined,
      modelVariant: metadata.modelVariant,
      bodyType: metadata.bodyType,
      fuelType: metadata.fuelType,
      transmission: metadata.transmission,
      engine: metadata.engine,
    },
  };
}

/**
 * VERIFIED passports from the Ponder HTTP API plus full metadata JSON per
 * tokenUri (engine/modelVariant are not in the Ponder table). Results are
 * index-ordered — output is deterministic at any concurrency. Every row
 * yields exactly one observation or one metadata failure.
 */
export async function fetchVerifiedObservations(
  options: FetchVerifiedObservationsOptions = {},
): Promise<CommonsObservationsResult> {
  const {
    ponderOrigin = ponderBaseUrl(),
    fetchPonderJson = defaultPonderJson,
    readMetadataDocument: readDocument = readMetadataDocument,
    pageLimit = 100,
    maxPages = Number.POSITIVE_INFINITY,
    concurrency = 1,
  } = options;

  const rows = await fetchVerifiedPassports(
    ponderOrigin,
    fetchPonderJson,
    pageLimit,
    maxPages,
  );

  const outcomes = await mapWithConcurrency(rows, concurrency, (row) =>
    buildObservation(row, readDocument),
  );

  const observations: VincentObservation[] = [];
  const metadataFailures: CommonsMetadataFailure[] = [];
  const verifierByTokenId: Record<string, string> = {};

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const outcome = outcomes[i];
    const verifier = row.verifier?.trim().toLowerCase();
    if (verifier) verifierByTokenId[row.id] = verifier;
    if ("observation" in outcome) {
      observations.push(outcome.observation);
    } else {
      metadataFailures.push(outcome.failure);
    }
  }

  return { observations, verifierByTokenId, metadataFailures };
}
