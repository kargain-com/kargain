/**
 * In-memory writer for ingest tests + chain-free replay digest proof.
 */
import type {
  IngestRefusalDraft,
  StructuredPayloadDraft,
} from "../lib/svm/parse-transaction-ingest.js";
import type {
  BootstrapCatchupState,
  CatchupIncident,
} from "../lib/svm/ingest-refusal.js";
import type { SvmRawWriter } from "../svm-ingest/svm-raw-writer.js";

export function createMemorySvmRawWriter(): SvmRawWriter & {
  payloads: StructuredPayloadDraft[];
  refusals: IngestRefusalDraft[];
} {
  const payloads: StructuredPayloadDraft[] = [];
  const refusals: IngestRefusalDraft[] = [];
  let cursor: {
    lastContiguousSlot: number;
    bootstrapState: BootstrapCatchupState | null;
    catchupIncident: CatchupIncident | null;
  } | null = null;

  return {
    payloads,
    refusals,
    async insertStructuredPayload(row) {
      if (payloads.some((p) => p.id === row.id)) return false;
      payloads.push(row);
      return true;
    },
    async insertIngestRefusal(row) {
      if (refusals.some((r) => r.id === row.id)) return false;
      refusals.push(row);
      return true;
    },
    async insertStructuredPayloads(rows) {
      let n = 0;
      for (const row of rows) {
        if (await this.insertStructuredPayload(row)) n += 1;
      }
      return n;
    },
    async insertIngestRefusals(rows) {
      let n = 0;
      for (const row of rows) {
        if (await this.insertIngestRefusal(row)) n += 1;
      }
      return n;
    },
    async getCursor(namespace) {
      void namespace;
      if (!cursor) return null;
      return { ...cursor };
    },
    async upsertCursor(args) {
      void args.namespace;
      cursor = {
        lastContiguousSlot: args.lastContiguousSlot,
        bootstrapState: args.bootstrapState,
        catchupIncident: args.catchupIncident,
      };
    },
  };
}
