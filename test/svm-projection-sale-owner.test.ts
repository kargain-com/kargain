/**
 * ADR 0027: Solana projected owner follows stored sale events.
 * Live fold and rebuild produce the same owner after every step.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { encodeSvmPubkeyBytes } from "../lib/web3/protocol-address.js";
import { emptyEntityProjectionReplayState } from "../lib/svm/passport-entity-projection.js";
import {
  emptyProjectionReplayState,
  projectStructuredPayload,
  projectStructuredPayloadsOrderedWithState,
  type ProjectionSaleOwnerRefusal,
  type RawPayloadForProjection,
} from "../lib/svm/project-raw-to-projection.js";
import {
  emptyInlineProjectionState,
  projectPayloadsIntoWriter,
} from "../svm-ingest/projection-projector.js";
import { ingestBlockFromFixture } from "../svm-ingest/ingest-loop.js";
import {
  BOUGHT_DISC,
  CONSIGNMENT_CLOSED_DISC,
  CONSIGNMENT_OPENED_DISC,
  EXTERNAL_PAYMENT_CONFIRMED_DISC,
  PASSPORT_MINTED_DISC,
  REVERSAL_COMPLETED_DISC,
  SETTLED_DISC,
  buildBoughtBody,
  buildConsignmentClosedBody,
  buildConsignmentOpenedBody,
  buildExternalPaymentConfirmedBody,
  buildPassportMintedBody,
  buildReversalCompletedBody,
  buildSettledBody,
  fixturePubkey,
} from "./fixtures/svm-ingest/borsh-fixtures.js";
import {
  FIXTURE_ASCENDING_PROGRAM,
  FIXTURE_FIXED_PRICE_PROGRAM,
  FIXTURE_NAMESPACE,
  FIXTURE_PASSPORT_PROGRAM,
  FIXTURE_SALE_FOLLOWED_PROGRAMS,
  FIXTURE_TOKEN_ID,
  passportMintedProgramDataLine,
} from "./fixtures/svm-ingest/fixture-block.js";
import { createMemorySvmProjectionWriter } from "./svm-projection-memory-writer.js";
import { createMemorySvmRawWriter } from "./svm-ingest-memory-writer.js";

const TOKEN = FIXTURE_TOKEN_ID;
const TOKEN_STR = TOKEN.toString();
const SELLER = encodeSvmPubkeyBytes(fixturePubkey(3));
const BUYER = encodeSvmPubkeyBytes(fixturePubkey(7));
const SECOND_BUYER = encodeSvmPubkeyBytes(fixturePubkey(8));

function payloadBytes(discriminatorHex: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(discriminatorHex, "hex"), body]);
}

function rawRow(args: {
  slot: number;
  logIndex: number;
  contractName: string;
  eventName: string;
  payloadBytes: Buffer;
}): RawPayloadForProjection {
  return {
    id: `${FIXTURE_NAMESPACE}:${args.slot}:0:${args.logIndex}`,
    namespace: FIXTURE_NAMESPACE,
    slot: args.slot,
    txIndexInBlock: 0,
    logIndex: args.logIndex,
    contractName: args.contractName,
    eventName: args.eventName,
    payloadBytes: args.payloadBytes,
  };
}

function mintRow(slot: number): RawPayloadForProjection {
  return rawRow({
    slot,
    logIndex: 0,
    contractName: "KarPassport",
    eventName: "PassportMinted",
    payloadBytes: payloadBytes(
      PASSPORT_MINTED_DISC,
      buildPassportMintedBody({ tokenId: TOKEN, toSeed: 3 }),
    ),
  });
}

function ownerAfter(
  rows: readonly RawPayloadForProjection[],
): string | undefined {
  const { batch } = projectStructuredPayloadsOrderedWithState(rows);
  return batch.passports.find((p) => p.id === TOKEN_STR)?.owner;
}

function refusalsOf(
  rows: readonly RawPayloadForProjection[],
): ProjectionSaleOwnerRefusal[] {
  return projectStructuredPayloadsOrderedWithState(rows).refusals;
}

async function liveOwner(
  rows: readonly RawPayloadForProjection[],
): Promise<string | undefined> {
  const writer = createMemorySvmProjectionWriter();
  let state = emptyInlineProjectionState();
  for (const raw of rows) {
    state = await projectPayloadsIntoWriter(
      writer,
      [
        {
          ...raw,
          txSignature: "sale-owner-live",
          emittingProgram: FIXTURE_PASSPORT_PROGRAM,
          discriminator: raw.payloadBytes.subarray(0, 8),
        },
      ],
      state,
    );
  }
  return writer.passports.find((p) => p.id === TOKEN_STR)?.owner;
}

async function assertLiveEqualsRebuild(
  rows: readonly RawPayloadForProjection[],
  expectedOwner: string,
): Promise<void> {
  const rebuild = ownerAfter(rows);
  const live = await liveOwner(rows);
  assert.equal(rebuild, expectedOwner);
  assert.equal(live, expectedOwner);
}

describe("svm projection sale owner", () => {
  it("mint → open → buy → buyer opens again → second buyer", async () => {
    const mint = mintRow(1);
    const open1 = rawRow({
      slot: 2,
      logIndex: 0,
      contractName: "FixedPriceConsignment",
      eventName: "ConsignmentOpened",
      payloadBytes: payloadBytes(
        CONSIGNMENT_OPENED_DISC,
        buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
      ),
    });
    const buy1 = rawRow({
      slot: 3,
      logIndex: 0,
      contractName: "FixedPriceConsignment",
      eventName: "Bought",
      payloadBytes: payloadBytes(
        BOUGHT_DISC,
        buildBoughtBody({ tokenId: TOKEN, buyerSeed: 7 }),
      ),
    });
    const open2 = rawRow({
      slot: 4,
      logIndex: 0,
      contractName: "FixedPriceConsignment",
      eventName: "ConsignmentOpened",
      payloadBytes: payloadBytes(
        CONSIGNMENT_OPENED_DISC,
        buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 7 }),
      ),
    });
    const buy2 = rawRow({
      slot: 5,
      logIndex: 0,
      contractName: "FixedPriceConsignment",
      eventName: "Bought",
      payloadBytes: payloadBytes(
        BOUGHT_DISC,
        buildBoughtBody({ tokenId: TOKEN, buyerSeed: 8 }),
      ),
    });

    await assertLiveEqualsRebuild([mint], SELLER);
    await assertLiveEqualsRebuild([mint, open1], SELLER);
    await assertLiveEqualsRebuild([mint, open1, buy1], BUYER);
    await assertLiveEqualsRebuild([mint, open1, buy1, open2], BUYER);
    await assertLiveEqualsRebuild([mint, open1, buy1, open2, buy2], SECOND_BUYER);
  });

  it("external confirmation writes the buyer", async () => {
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      rawRow({
        slot: 3,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ExternalPaymentConfirmed",
        payloadBytes: payloadBytes(
          EXTERNAL_PAYMENT_CONFIRMED_DISC,
          buildExternalPaymentConfirmedBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
    ];
    await assertLiveEqualsRebuild(rows.slice(0, 2), SELLER);
    await assertLiveEqualsRebuild(rows, BUYER);
  });

  it("auction settle writes the buyer", async () => {
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      rawRow({
        slot: 3,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "Settled",
        payloadBytes: payloadBytes(
          SETTLED_DISC,
          buildSettledBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
    ];
    await assertLiveEqualsRebuild(rows.slice(0, 2), SELLER);
    await assertLiveEqualsRebuild(rows, BUYER);
  });

  it("completed reversal restores the Ascending open seller", async () => {
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      rawRow({
        slot: 3,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "Settled",
        payloadBytes: payloadBytes(
          SETTLED_DISC,
          buildSettledBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
      rawRow({
        slot: 4,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "ReversalCompleted",
        payloadBytes: payloadBytes(
          REVERSAL_COMPLETED_DISC,
          buildReversalCompletedBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
    ];
    await assertLiveEqualsRebuild(rows.slice(0, 3), BUYER);
    await assertLiveEqualsRebuild(rows, SELLER);
  });

  it("withdrawal leaves the seller as projected owner", async () => {
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      rawRow({
        slot: 3,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ConsignmentClosed",
        payloadBytes: payloadBytes(
          CONSIGNMENT_CLOSED_DISC,
          buildConsignmentClosedBody({ tokenId: TOKEN }),
        ),
      }),
    ];
    await assertLiveEqualsRebuild(rows.slice(0, 2), SELLER);
    await assertLiveEqualsRebuild(rows, SELLER);
  });

  it("undecodable sale event keeps the last owner and returns the same refusal live and on rebuild", async () => {
    const bad = rawRow({
      slot: 3,
      logIndex: 0,
      contractName: "FixedPriceConsignment",
      eventName: "Bought",
      payloadBytes: payloadBytes(BOUGHT_DISC, Buffer.from([1, 2, 3])),
    });
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      bad,
    ];

    await assertLiveEqualsRebuild(rows, SELLER);
    const rebuildRefusals = refusalsOf(rows);
    assert.deepEqual(rebuildRefusals, [
      { eventId: bad.id, cause: "payload_undecodable" },
    ]);

    const liveReplay = emptyProjectionReplayState();
    const liveEntity = emptyEntityProjectionReplayState();
    const liveRefusals: ProjectionSaleOwnerRefusal[] = [];
    for (const raw of rows) {
      const batch = projectStructuredPayload(raw, liveReplay, liveEntity);
      if (batch) liveRefusals.push(...batch.refusals);
    }
    assert.deepEqual(liveRefusals, rebuildRefusals);
    assert.equal(liveEntity.entities.get(TOKEN_STR)?.owner, SELLER);
  });

  it("ReversalCompleted without a stored Ascending seller keeps the last owner", async () => {
    const reversal = rawRow({
      slot: 3,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "ReversalCompleted",
      payloadBytes: payloadBytes(
        REVERSAL_COMPLETED_DISC,
        buildReversalCompletedBody({ tokenId: TOKEN, buyerSeed: 7 }),
      ),
    });
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "Settled",
        payloadBytes: payloadBytes(
          SETTLED_DISC,
          buildSettledBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
      reversal,
    ];
    await assertLiveEqualsRebuild(rows.slice(0, 2), BUYER);
    await assertLiveEqualsRebuild(rows, BUYER);
    assert.deepEqual(refusalsOf(rows), [
      { eventId: reversal.id, cause: "reversal_seller_absent" },
    ]);
  });

  it("undecodable Ascending ConsignmentOpened refuses and does not keep an earlier seller", async () => {
    const firstOpen = rawRow({
      slot: 2,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "ConsignmentOpened",
      payloadBytes: payloadBytes(
        CONSIGNMENT_OPENED_DISC,
        buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
      ),
    });
    const settled = rawRow({
      slot: 3,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "Settled",
      payloadBytes: payloadBytes(
        SETTLED_DISC,
        buildSettledBody({ tokenId: TOKEN, buyerSeed: 7 }),
      ),
    });
    const badOpen = rawRow({
      slot: 4,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "ConsignmentOpened",
      payloadBytes: payloadBytes(CONSIGNMENT_OPENED_DISC, Buffer.from([1, 2, 3])),
    });
    const reversal = rawRow({
      slot: 5,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "ReversalCompleted",
      payloadBytes: payloadBytes(
        REVERSAL_COMPLETED_DISC,
        buildReversalCompletedBody({ tokenId: TOKEN, buyerSeed: 7 }),
      ),
    });
    const beforeBad = [mintRow(1), firstOpen, settled];
    await assertLiveEqualsRebuild(beforeBad, BUYER);
    const withBad = [...beforeBad, badOpen];
    await assertLiveEqualsRebuild(withBad, BUYER);
    assert.deepEqual(refusalsOf(withBad), [
      { eventId: badOpen.id, cause: "payload_undecodable" },
    ]);
    const withReversal = [...withBad, reversal];
    await assertLiveEqualsRebuild(withReversal, BUYER);
    assert.deepEqual(refusalsOf(withReversal), [
      { eventId: badOpen.id, cause: "payload_undecodable" },
      { eventId: reversal.id, cause: "reversal_seller_absent" },
    ]);
  });

  it("FixedPrice ConsignmentOpened is not the reversal seller", async () => {
    const reversal = rawRow({
      slot: 4,
      logIndex: 0,
      contractName: "AscendingConsignment",
      eventName: "ReversalCompleted",
      payloadBytes: payloadBytes(
        REVERSAL_COMPLETED_DISC,
        buildReversalCompletedBody({ tokenId: TOKEN, buyerSeed: 7 }),
      ),
    });
    const rows = [
      mintRow(1),
      rawRow({
        slot: 2,
        logIndex: 0,
        contractName: "FixedPriceConsignment",
        eventName: "ConsignmentOpened",
        payloadBytes: payloadBytes(
          CONSIGNMENT_OPENED_DISC,
          buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
        ),
      }),
      rawRow({
        slot: 3,
        logIndex: 0,
        contractName: "AscendingConsignment",
        eventName: "Settled",
        payloadBytes: payloadBytes(
          SETTLED_DISC,
          buildSettledBody({ tokenId: TOKEN, buyerSeed: 7 }),
        ),
      }),
      reversal,
    ];
    await assertLiveEqualsRebuild(rows, BUYER);
    assert.deepEqual(refusalsOf(rows), [
      { eventId: reversal.id, cause: "reversal_seller_absent" },
    ]);
  });

  it("live ingest of a sale fold matches rebuild", async () => {
    const rawWriter = createMemorySvmRawWriter();
    const inlineWriter = createMemorySvmProjectionWriter();
    let inlineState = emptyInlineProjectionState();
    const projector = {
      projectPayloads: async (
        payloads: readonly (typeof rawWriter.payloads)[number][],
      ) => {
        inlineState = await projectPayloadsIntoWriter(
          inlineWriter,
          [...payloads],
          inlineState,
        );
      },
    };

    const blocks = [
      {
        slot: 600_001,
        transactions: [
          {
            signature: "saleMint11111111111111111111111111111111111111111111111",
            metaErr: null,
            logMessages: [
              `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
              passportMintedProgramDataLine(),
              `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
            ],
          },
        ],
      },
      {
        slot: 600_002,
        transactions: [
          {
            signature: "saleOpen11111111111111111111111111111111111111111111111",
            metaErr: null,
            logMessages: [
              `Program ${FIXTURE_FIXED_PRICE_PROGRAM} invoke [1]`,
              `Program data: ${payloadBytes(
                CONSIGNMENT_OPENED_DISC,
                buildConsignmentOpenedBody({ tokenId: TOKEN, sellerSeed: 3 }),
              ).toString("base64")}`,
              `Program ${FIXTURE_FIXED_PRICE_PROGRAM} success`,
            ],
          },
        ],
      },
      {
        slot: 600_003,
        transactions: [
          {
            signature: "saleBuy111111111111111111111111111111111111111111111111",
            metaErr: null,
            logMessages: [
              `Program ${FIXTURE_FIXED_PRICE_PROGRAM} invoke [1]`,
              `Program data: ${payloadBytes(
                BOUGHT_DISC,
                buildBoughtBody({ tokenId: TOKEN, buyerSeed: 7 }),
              ).toString("base64")}`,
              `Program ${FIXTURE_FIXED_PRICE_PROGRAM} success`,
            ],
          },
        ],
      },
    ];

    let lastSlot = 600_000;
    for (const block of blocks) {
      await ingestBlockFromFixture({
        namespace: FIXTURE_NAMESPACE,
        block,
        followedPrograms: FIXTURE_SALE_FOLLOWED_PROGRAMS,
        writer: rawWriter,
        projector,
        lastContiguousSlot: lastSlot,
      });
      lastSlot = block.slot;
    }

    const rebuild = projectStructuredPayloadsOrderedWithState(
      rawWriter.payloads,
    );
    assert.equal(inlineWriter.passports[0]?.owner, BUYER);
    assert.equal(rebuild.batch.passports[0]?.owner, BUYER);
  });
});
