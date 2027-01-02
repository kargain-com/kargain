/**
 * Stand comparison: fold landed transaction logs through the same projector
 * svm-ingest uses, then assert projected owner against the Core asset.
 *
 * Followed program ids are the stand deploy ids, never the commercial registry.
 */

import assert from "node:assert/strict";

import { parseTransactionForIngest } from "../../lib/svm/parse-transaction-ingest.ts";
import {
  projectStructuredPayloadsOrderedWithState,
  type RawPayloadForProjection,
} from "../../lib/svm/project-raw-to-projection.ts";
import { tokenIdFromBytes32 } from "../../lib/svm/event-payload-decode.ts";
import type { FollowedProgram } from "../../lib/svm/ingest-config.ts";
import { RPC_MAX_SUPPORTED_TRANSACTION_VERSION } from "../../lib/svm/rpc-max-supported-transaction-version.ts";

import { STAND_SVM_NAMESPACE } from "./constants.ts";
import {
  coreOwner,
  loadDeployProgramId,
  type Conn,
  type Pk,
} from "./stand-passport-commerce.ts";

const STAND_NAMESPACE = Number(STAND_SVM_NAMESPACE);

export type StandProjectedOwnerLedger = {
  catchUp: (asset: Pk) => Promise<void>;
  projectedOwner: (tokenId: string) => string | undefined;
};

function standFollowedPrograms(): FollowedProgram[] {
  return [
    {
      slug: "kar-passport",
      programId: loadDeployProgramId("kar_passport").toBase58(),
      evidenceKey: "kar_passport",
      deploySlot: 0,
    },
    {
      slug: "kar-fixed-price",
      programId: loadDeployProgramId("kar_fixed_price").toBase58(),
      evidenceKey: "kar_fixed_price",
      deploySlot: 0,
    },
    {
      slug: "kar-ascending",
      programId: loadDeployProgramId("kar_ascending").toBase58(),
      evidenceKey: "kar_ascending",
      deploySlot: 0,
    },
  ];
}

export function createStandProjectedOwnerLedger(
  conn: Conn,
): StandProjectedOwnerLedger {
  const followedPrograms = standFollowedPrograms();
  const seen = new Set<string>();
  const rows: RawPayloadForProjection[] = [];
  let txIndex = 0;

  return {
    async catchUp(asset: Pk) {
      const signatures = await conn.getSignaturesForAddress(
        asset,
        { limit: 100 },
        "confirmed",
      );
      for (const row of [...signatures].reverse()) {
        if (seen.has(row.signature)) continue;
        const tx = await conn.getTransaction(row.signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
        });
        assert.ok(tx, `stand tx missing for ${row.signature}`);
        const parsed = parseTransactionForIngest({
          namespace: STAND_NAMESPACE,
          slot: tx.slot,
          txIndexInBlock: txIndex,
          txSignature: row.signature,
          logMessages: tx.meta?.logMessages ?? null,
          metaErr: tx.meta?.err ?? null,
          followedPrograms,
        });
        txIndex += 1;
        for (const payload of parsed.payloads) {
          rows.push({
            id: payload.id,
            namespace: payload.namespace,
            slot: payload.slot,
            txIndexInBlock: payload.txIndexInBlock,
            logIndex: payload.logIndex,
            contractName: payload.contractName,
            eventName: payload.eventName,
            payloadBytes: payload.payloadBytes,
          });
        }
        seen.add(row.signature);
      }
    },
    projectedOwner(tokenId: string) {
      const { batch } = projectStructuredPayloadsOrderedWithState(rows);
      return batch.passports.find((passport) => passport.id === tokenId)?.owner;
    },
  };
}

export async function assertStandProjectedOwner(args: {
  conn: Conn;
  ledger: StandProjectedOwnerLedger;
  asset: Pk;
  tokenId: Buffer;
  expectedProjectedOwner: string;
  label: string;
}): Promise<void> {
  await args.ledger.catchUp(args.asset);
  const tokenId = tokenIdFromBytes32(new Uint8Array(args.tokenId));
  const projected = args.ledger.projectedOwner(tokenId);
  assert.equal(
    projected,
    args.expectedProjectedOwner,
    `${args.label}: projected owner`,
  );
}

export async function coreOwnerBase58(conn: Conn, asset: Pk): Promise<string> {
  const info = await conn.getAccountInfo(asset);
  assert.ok(info, "Core asset missing");
  return coreOwner(info.data as Buffer).toBase58();
}
