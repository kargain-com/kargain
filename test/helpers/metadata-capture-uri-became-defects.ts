/**
 * Planted ADR 0021 reader / capture-health defects and named port checks.
 */

import type pg from "pg";

import type { PendingUri } from "@/lib/metadata-capture/pending-uri";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";

import {
  NEW_SCHEMA,
  NEW_SCHEMA_B,
  NS,
  OLD_SCHEMA,
  URI_A,
  URI_BAD,
  URI_PASSPORT,
  type ReaderCheck,
  type UriBecameReaderPort,
} from "./metadata-capture-uri-became-port.ts";
import {
  STORAGE_EPHEMERAL_RETENTION_MS,
  STORAGE_SERVICES,
} from "@/lib/storage/storage-service-rows";
import {
  referenceAgeAgainstService,
  referenceListPendingUris,
  referenceSummarizeHealth,
} from "./metadata-capture-uri-became-reference.ts";
import {
  seedMergeWorld,
  seedNewOnlyVerifier,
  seedOldOnlyVerifier,
  wipeAndBuildWorld,
} from "./metadata-capture-uri-became-world.ts";

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/** Plant: always SELECT last_metadata_change_at on verifier (errors on old shape). */
async function plantListNamesColumn(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const schemas = await client.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace
     WHERE nspname = 'kargain' OR nspname ~ '^k_[0-9a-f]{40}$'
     ORDER BY nspname`,
  );
  const out: PendingUri[] = [];
  for (const { nspname } of schemas.rows) {
    const q = `
      SELECT v.chain_id::bigint AS namespace, v.metadata_uri AS uri,
             v.last_metadata_change_at::text AS became_current_at
      FROM ${quoteIdent(nspname)}.verifier v
      WHERE v.metadata_uri <> ''
        AND NOT EXISTS (
          SELECT 1 FROM ${METADATA_SCHEMA}.kar_pro_document d
          WHERE d.namespace = v.chain_id AND d.uri = v.metadata_uri
        )
    `;
    const res = await client.query<{
      namespace: string;
      uri: string;
      became_current_at: string | null;
    }>(q);
    for (const r of res.rows) {
      out.push({
        kind: "kar_pro",
        namespace: Number(r.namespace),
        uri: r.uri,
        becameCurrentAtSec:
          r.became_current_at == null || Number(r.became_current_at) <= 0
            ? null
            : Number(r.became_current_at),
      });
    }
  }
  return out;
}

function firstWins(rows: PendingUri[]): PendingUri[] {
  const seen = new Set<string>();
  const out: PendingUri[] = [];
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function latestWins(rows: PendingUri[]): PendingUri[] {
  const best = new Map<string, PendingUri>();
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    const prev = best.get(key);
    if (prev == null) {
      best.set(key, p);
      continue;
    }
    const a = prev.becameCurrentAtSec;
    const b = p.becameCurrentAtSec;
    if (a == null && b != null) {
      best.set(key, p);
      continue;
    }
    if (a != null && b == null) continue;
    if (a != null && b != null && b > a) best.set(key, p);
  }
  return [...best.values()];
}

function missingOverridesKnown(rows: PendingUri[]): PendingUri[] {
  const best = new Map<string, PendingUri>();
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    const prev = best.get(key);
    if (prev == null) {
      best.set(key, p);
      continue;
    }
    if (p.becameCurrentAtSec == null) best.set(key, p);
  }
  return [...best.values()];
}

export type PlantedReaderDefect = {
  key: string;
  doc: string;
  port: UriBecameReaderPort;
  prepare: (client: pg.Pool | pg.PoolClient) => Promise<void>;
  violates: (
    port: UriBecameReaderPort,
    client: pg.Pool | pg.PoolClient,
  ) => Promise<boolean>;
};

async function pendingByUri(
  port: UriBecameReaderPort,
  client: pg.Pool | pg.PoolClient,
  uri: string,
): Promise<PendingUri | undefined> {
  const list = await port.listPendingUris(client);
  return list.find((p) => p.uri === uri);
}

export const NAMED_READER_CHECKS: ReaderCheck[] = [
  {
    key: "listing_never_errors",
    doc: "listing never errors across old/new/both/svm worlds",
    violates: async (port, client) => {
      for (const kind of [
        "old_only",
        "new_only",
        "both",
        "both_with_svm",
      ] as const) {
        await wipeAndBuildWorld(client, kind);
        try {
          await port.listPendingUris(client);
        } catch {
          return true;
        }
      }
      return false;
    },
  },
  {
    key: "reader_names_column_without_it",
    doc: "the reader names the column on a schema without it",
    violates: async (port, client) => {
      await seedOldOnlyVerifier(client);
      try {
        await port.listPendingUris(client);
        return false;
      } catch {
        return true;
      }
    },
  },
  {
    key: "old_shape_verifier_unaged",
    doc: "verifier URIs from the old shape are unaged",
    violates: async (port, client) => {
      await seedOldOnlyVerifier(client);
      const row = await pendingByUri(port, client, URI_A);
      return row == null || row.becameCurrentAtSec != null;
    },
  },
  {
    key: "new_shape_verifier_uris_carry_time",
    doc: "verifier URIs from the new shape carry their time",
    violates: async (port, client) => {
      await seedNewOnlyVerifier(client, 200n);
      const row = await pendingByUri(port, client, URI_A);
      return row?.becameCurrentAtSec !== 200;
    },
  },
  {
    key: "ar_filter_unchanged",
    doc: "the ar:// id filter is unchanged",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const list = await port.listPendingUris(client);
      return list.some((p) => p.uri === URI_BAD);
    },
  },
  {
    key: "first_row_wins_merge",
    doc: "the first row wins a merge",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "missing_time_overrides_known",
    doc: "a missing time overrides a known one",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_A);
      return row?.becameCurrentAtSec == null;
    },
  },
  {
    key: "latest_known_time_wins_merge",
    doc: "the latest known time wins a merge",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "kar_pro_refused_by_aging",
    doc: "kar_pro refused by aging",
    violates: async (port, client) => {
      await seedNewOnlyVerifier(client, 100n);
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      return health.unagedPendingCount > 0;
    },
  },
  {
    key: "kar_pro_ages_like_passport",
    doc: "a kar_pro URI with a time ages by the same rule as a passport",
    violates: async (port, _client) => {
      const became = 1_700_000_000;
      const ephemeralNs = NS; // 84532 → turbo-ario-sandbox (ephemeral)
      const passport: PendingUri = {
        kind: "passport",
        namespace: ephemeralNs,
        uri: URI_PASSPORT,
        becameCurrentAtSec: became,
      };
      const karPro: PendingUri = {
        kind: "kar_pro",
        namespace: ephemeralNs,
        uri: URI_A,
        becameCurrentAtSec: became,
      };
      const nowInside = became * 1000 + 60_000;
      const nowPast =
        became * 1000 + STORAGE_EPHEMERAL_RETENTION_MS + 60_000;

      const healthEqual = (
        a: ReturnType<UriBecameReaderPort["summarizeHealth"]>,
        b: ReturnType<UriBecameReaderPort["summarizeHealth"]>,
      ) =>
        a.lostPastRetentionCount === b.lostPastRetentionCount &&
        a.unagedPendingCount === b.unagedPendingCount &&
        a.oldestRecoverablePendingAt === b.oldestRecoverablePendingAt;

      if (
        !healthEqual(
          port.summarizeHealth([passport], nowInside),
          port.summarizeHealth([karPro], nowInside),
        )
      ) {
        return true;
      }
      if (
        !healthEqual(
          port.summarizeHealth([passport], nowPast),
          port.summarizeHealth([karPro], nowPast),
        )
      ) {
        return true;
      }

      // Permanent service row: same time must classify the same for both kinds.
      const permanent = STORAGE_SERVICES["turbo-ardrive"];
      const pastAnyEphemeral = nowPast;
      if (
        referenceAgeAgainstService(passport, pastAnyEphemeral, permanent) !==
        referenceAgeAgainstService(karPro, pastAnyEphemeral, permanent)
      ) {
        return true;
      }
      if (
        referenceAgeAgainstService(passport, pastAnyEphemeral, permanent) !==
        "recoverable"
      ) {
        return true;
      }
      return false;
    },
  },
  {
    key: "kar_pro_without_time_unaged",
    doc: "a kar_pro URI without a time is unaged",
    violates: async (port, client) => {
      await seedNewOnlyVerifier(client, 0n);
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      return health.unagedPendingCount < 1;
    },
  },
];

/** Collect raw pending rows from all sources without dedupe. */
async function collectRaw(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const schemas = [NEW_SCHEMA, NEW_SCHEMA_B, OLD_SCHEMA];
  const out: PendingUri[] = [];
  for (const schema of schemas) {
    const has = await client.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'passport' LIMIT 1`,
      [schema],
    );
    if ((has.rowCount ?? 0) > 0) {
      const passports = await client.query<{
        namespace: string;
        uri: string;
        became_current_at: string;
      }>(
        `SELECT chain_id::text AS namespace, token_uri AS uri,
                last_metadata_change_at::text AS became_current_at
         FROM ${quoteIdent(schema)}.passport WHERE token_uri <> ''`,
      );
      for (const r of passports.rows) {
        const n = Number(r.became_current_at);
        out.push({
          kind: "passport",
          namespace: Number(r.namespace),
          uri: r.uri,
          becameCurrentAtSec: n > 0 ? n : null,
        });
      }
    }
    const hasV = await client.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'verifier' LIMIT 1`,
      [schema],
    );
    if ((hasV.rowCount ?? 0) > 0) {
      const hasCol = await client.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'verifier'
           AND column_name = 'last_metadata_change_at' LIMIT 1`,
        [schema],
      );
      const timeSel =
        (hasCol.rowCount ?? 0) > 0
          ? "last_metadata_change_at::text"
          : "NULL::text";
      const verifiers = await client.query<{
        namespace: string;
        uri: string;
        became_current_at: string | null;
      }>(
        `SELECT chain_id::text AS namespace, metadata_uri AS uri,
                ${timeSel} AS became_current_at
         FROM ${quoteIdent(schema)}.verifier WHERE metadata_uri <> ''`,
      );
      for (const r of verifiers.rows) {
        const n = r.became_current_at == null ? 0 : Number(r.became_current_at);
        out.push({
          kind: "kar_pro",
          namespace: Number(r.namespace),
          uri: r.uri,
          becameCurrentAtSec: n > 0 ? n : null,
        });
      }
    }
  }
  const svm = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'kargain_svm_projection' AND table_name = 'passport'
     LIMIT 1`,
  );
  if ((svm.rowCount ?? 0) > 0) {
    const rows = await client.query<{
      namespace: string;
      uri: string;
      became_current_at: string;
    }>(
      `SELECT chain_id::text AS namespace, token_uri AS uri,
              last_metadata_change_at::text AS became_current_at
       FROM kargain_svm_projection.passport WHERE token_uri <> ''`,
    );
    for (const r of rows.rows) {
      const n = Number(r.became_current_at);
      out.push({
        kind: "passport",
        namespace: Number(r.namespace),
        uri: r.uri,
        becameCurrentAtSec: n > 0 ? n : null,
      });
    }
  }
  void NS;
  return out;
}

export const PLANTED_READER_DEFECTS: PlantedReaderDefect[] = [
  {
    key: "listing_never_errors",
    doc: "listing never errors across old/new/both/svm worlds",
    prepare: async (client) => {
      await wipeAndBuildWorld(client, "old_only");
    },
    port: {
      listPendingUris: plantListNamesColumn,
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      try {
        await port.listPendingUris(client);
        return false;
      } catch {
        return true;
      }
    },
  },
  {
    key: "reader_names_column_without_it",
    doc: "the reader names the column on a schema without it",
    prepare: seedOldOnlyVerifier,
    port: {
      listPendingUris: plantListNamesColumn,
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      try {
        await port.listPendingUris(client);
        return false;
      } catch {
        return true;
      }
    },
  },
  {
    key: "old_shape_verifier_unaged",
    doc: "verifier URIs from the old shape are unaged",
    prepare: seedOldOnlyVerifier,
    port: {
      listPendingUris: async (client) => {
        const list = await referenceListPendingUris(client);
        return list.map((p) =>
          p.kind === "kar_pro" ? { ...p, becameCurrentAtSec: 999 } : p,
        );
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_A);
      return row == null || row.becameCurrentAtSec != null;
    },
  },
  {
    key: "new_shape_verifier_uris_carry_time",
    doc: "verifier URIs from the new shape carry their time",
    prepare: (client) => seedNewOnlyVerifier(client, 200n),
    port: {
      listPendingUris: async (client) => {
        const list = await referenceListPendingUris(client);
        return list.map((p) =>
          p.kind === "kar_pro" ? { ...p, becameCurrentAtSec: null } : p,
        );
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_A);
      return row?.becameCurrentAtSec !== 200;
    },
  },
  {
    key: "ar_filter_unchanged",
    doc: "the ar:// id filter is unchanged",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return raw;
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const list = await port.listPendingUris(client);
      return list.some((p) => p.uri === URI_BAD);
    },
  },
  {
    key: "first_row_wins_merge",
    doc: "the first row wins a merge",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return firstWins(raw).filter((p) => p.uri.startsWith("ar://"));
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "missing_time_overrides_known",
    doc: "a missing time overrides a known one",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return missingOverridesKnown(raw).filter((p) =>
          p.uri.startsWith("ar://"),
        );
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_A);
      return row?.becameCurrentAtSec == null;
    },
  },
  {
    key: "latest_known_time_wins_merge",
    doc: "the latest known time wins a merge",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return latestWins(raw).filter((p) => p.uri.startsWith("ar://"));
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec === 300;
    },
  },
  {
    key: "kar_pro_refused_by_aging",
    doc: "kar_pro refused by aging",
    prepare: (client) => seedNewOnlyVerifier(client, 100n),
    port: {
      listPendingUris: referenceListPendingUris,
      summarizeHealth: (pending, nowMs) => {
        const forced = pending.map((p) =>
          p.kind === "kar_pro"
            ? { ...p, becameCurrentAtSec: null as number | null }
            : p,
        );
        return referenceSummarizeHealth(forced, nowMs);
      },
    },
    violates: async (port, client) => {
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      return health.unagedPendingCount > 0;
    },
  },
  {
    key: "kar_pro_ages_like_passport",
    doc: "a kar_pro URI with a time ages by the same rule as a passport",
    prepare: async () => {
      /* pure summarizeHealth check — no DB seed */
    },
    port: {
      listPendingUris: referenceListPendingUris,
      summarizeHealth: (pending, nowMs) => {
        // Plant: age kar_pro as permanent (never lost).
        let lostPastRetentionCount = 0;
        let unagedPendingCount = 0;
        let oldestSec: number | null = null;
        for (const p of pending) {
          if (p.becameCurrentAtSec == null) {
            unagedPendingCount += 1;
            continue;
          }
          if (p.kind === "kar_pro") {
            if (oldestSec == null || p.becameCurrentAtSec < oldestSec) {
              oldestSec = p.becameCurrentAtSec;
            }
            continue;
          }
          const alone = referenceSummarizeHealth([p], nowMs);
          lostPastRetentionCount += alone.lostPastRetentionCount;
          unagedPendingCount += alone.unagedPendingCount;
          if (alone.oldestRecoverablePendingAt != null) {
            const sec = Math.trunc(
              Date.parse(alone.oldestRecoverablePendingAt) / 1000,
            );
            if (oldestSec == null || sec < oldestSec) oldestSec = sec;
          }
        }
        return {
          pendingUriCount: pending.length,
          oldestRecoverablePendingAt:
            oldestSec == null ? null : new Date(oldestSec * 1000).toISOString(),
          lostPastRetentionCount,
          unagedPendingCount,
        };
      },
    },
    violates: async (port, client) => {
      const check = NAMED_READER_CHECKS.find(
        (c) => c.key === "kar_pro_ages_like_passport",
      );
      if (check == null) return true;
      return check.violates(port, client);
    },
  },
  {
    key: "kar_pro_without_time_unaged",
    doc: "a kar_pro URI without a time is unaged",
    prepare: (client) => seedNewOnlyVerifier(client, 0n),
    port: {
      listPendingUris: referenceListPendingUris,
      summarizeHealth: () => ({
        pendingUriCount: 1,
        oldestRecoverablePendingAt: new Date(0).toISOString(),
        lostPastRetentionCount: 0,
        unagedPendingCount: 0,
      }),
    },
    violates: async (port, client) => {
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      return health.unagedPendingCount < 1;
    },
  },
];

/**
 * ADR-changing reader checks expected red on today's product.
 * Implementation PR (#131) flips these to green.
 */
export const PRODUCT_READER_RED_KEYS = [
  "new_shape_verifier_uris_carry_time",
  "first_row_wins_merge",
  "missing_time_overrides_known",
  "latest_known_time_wins_merge",
  "kar_pro_refused_by_aging",
  "kar_pro_ages_like_passport",
] as const;
