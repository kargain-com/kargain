/**
 * Seed kargain_svm_raw rows for the ADR 0027 Docker evidence run.
 * Schema apply and raw writes go through the ingest owners.
 */
import pg from "pg";

import { encodeSvmPubkeyBytes } from "../../lib/web3/protocol-address.ts";
import { requireSvmCommercialActive } from "../../lib/web3/commercial-active.ts";
import { namespaceFromLayerZeroEid } from "../../lib/web3/kargain-namespace.ts";
import { structuredPayloadRowId } from "../../lib/svm/ingest-refusal.ts";
import {
  applySvmRawSchema,
  createSvmRawWriter,
} from "../../svm-ingest/svm-raw-writer.ts";
import { applySvmProjectionSchema } from "../../svm-ingest/svm-projection-writer.ts";
import {
  BOUGHT_DISC,
  PASSPORT_MINTED_DISC,
  buildBoughtBody,
  buildPassportMintedBody,
  fixturePubkey,
  globalTokenId,
} from "../../test/fixtures/svm-ingest/borsh-fixtures.ts";

const NAMESPACE = Number(namespaceFromLayerZeroEid(40168));
const TOKEN = globalTokenId(NAMESPACE, 202);
const TOKEN_STR = TOKEN.toString();
const SELLER = encodeSvmPubkeyBytes(fixturePubkey(3));
const BUYER = encodeSvmPubkeyBytes(fixturePubkey(7));

function payloadBytes(discriminatorHex: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(discriminatorHex, "hex"), body]);
}

async function insertPayload(
  writer: ReturnType<typeof createSvmRawWriter>,
  args: {
    slot: number;
    logIndex: number;
    programId: string;
    contractName: string;
    eventName: string;
    payload: Buffer;
  },
): Promise<string> {
  const id = structuredPayloadRowId({
    namespace: NAMESPACE,
    slot: args.slot,
    txIndexInBlock: 0,
    logIndex: args.logIndex,
  });
  await writer.insertStructuredPayload({
    id,
    namespace: NAMESPACE,
    slot: args.slot,
    txIndexInBlock: 0,
    logIndex: args.logIndex,
    txSignature: `evidence-${args.slot}-${args.logIndex}`,
    emittingProgram: args.programId,
    discriminator: args.payload.subarray(0, 8),
    eventName: args.eventName,
    contractName: args.contractName,
    payloadBytes: args.payload,
  });
  return id;
}

async function main(): Promise<void> {
  const phase = process.argv[2];
  const url = process.env.SVM_EVIDENCE_DATABASE_URL?.trim();
  if (!url) throw new Error("SVM_EVIDENCE_DATABASE_URL required");
  const stack = requireSvmCommercialActive(NAMESPACE);
  const fixedPriceProgram = stack.fixedPriceConsignment;
  if (fixedPriceProgram == null || fixedPriceProgram.length === 0) {
    throw new Error("commercial Solana stack has no fixedPriceConsignment program id");
  }
  const pool = new pg.Pool({ connectionString: url });
  const writer = createSvmRawWriter(pool);
  try {
    if (phase === "schema") {
      await applySvmRawSchema(pool);
      await applySvmProjectionSchema(pool);
      return;
    }
    if (phase === "cursor") {
      const slot = Number(process.argv[3]);
      if (!Number.isInteger(slot) || slot <= 0) {
        throw new Error("cursor phase requires a positive slot");
      }
      await writer.upsertCursor({
        namespace: NAMESPACE,
        lastContiguousSlot: slot,
        bootstrapState: null,
        catchupIncident: null,
      });
      return;
    }
    if (phase === "mint") {
      await insertPayload(writer, {
        slot: 1,
        logIndex: 0,
        programId: stack.karPassport,
        contractName: "KarPassport",
        eventName: "PassportMinted",
        payload: payloadBytes(
          PASSPORT_MINTED_DISC,
          buildPassportMintedBody({ tokenId: TOKEN, toSeed: 3 }),
        ),
      });
      process.stdout.write(
        JSON.stringify({ tokenId: TOKEN_STR, seller: SELLER, buyer: BUYER }) +
          "\n",
      );
      return;
    }
    if (phase === "sale") {
      await insertPayload(writer, {
        slot: 2,
        logIndex: 0,
        programId: fixedPriceProgram,
        contractName: "FixedPriceConsignment",
        eventName: "Bought",
        payload: payloadBytes(
          BOUGHT_DISC,
          buildBoughtBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      });
      return;
    }
    if (phase === "undecodable") {
      const id = await insertPayload(writer, {
        slot: 3,
        logIndex: 0,
        programId: fixedPriceProgram,
        contractName: "FixedPriceConsignment",
        eventName: "Bought",
        payload: payloadBytes(BOUGHT_DISC, Buffer.from([1, 2, 3])),
      });
      process.stdout.write(id + "\n");
      return;
    }
    if (phase === "owner") {
      const res = await pool.query<{ owner: string }>(
        `SELECT owner FROM kargain_svm_projection.passport WHERE id = $1`,
        [TOKEN_STR],
      );
      const owner = res.rows[0]?.owner;
      if (owner == null) throw new Error("projected passport missing");
      process.stdout.write(owner + "\n");
      return;
    }
    throw new Error(`unknown phase ${phase ?? ""}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
