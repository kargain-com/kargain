/**
 * Reader port for ADR 0021 §d — pending URI list + capture-health aging.
 */

import type pg from "pg";

import type { PendingUri } from "@/lib/metadata-capture/pending-uri";
import type { PendingCaptureHealth } from "@/lib/metadata-capture/pending-capture-health";

export type UriBecameReaderPort = {
  listPendingUris: (client: pg.Pool | pg.PoolClient) => Promise<PendingUri[]>;
  summarizeHealth: (
    pending: readonly PendingUri[],
    nowMs: number,
  ) => PendingCaptureHealth;
};

export type ReaderCheck = {
  key: string;
  doc: string;
  /** true when the port violates the ADR rule on the prepared world. */
  violates: (
    port: UriBecameReaderPort,
    client: pg.Pool | pg.PoolClient,
  ) => Promise<boolean>;
};

export const OLD_SCHEMA = "kargain";
/** 40 hex — sorts before other k_* schemas (ADR 0016 owned name). */
export const NEW_SCHEMA = "k_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
/** Second post-0021 schema (sorts after NEW_SCHEMA). */
export const NEW_SCHEMA_B = "k_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

export const NS = 84532;

/** Valid ar:// + 43-char id (AR_ID_RE). */
export const URI_A =
  "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
export const URI_B =
  "ar://BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
export const URI_PASSPORT =
  "ar://PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP";
export const URI_BAD = "https://example.invalid/meta.json";
