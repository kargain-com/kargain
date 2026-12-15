/**
 * Planted negative control for ADR 0021 e2e same-URI assert.
 * After a name-only rename the listed time must stay at join — a stamp equal
 * to the rename block is the defect the old poll-to-expected missed.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertListedUriBecameCurrentAt } from "./helpers/uri-became-current-e2e-assert.ts";

describe("Kar Pro URI-became-current e2e assert plant", () => {
  const uri = `ar://${"P".repeat(43)}`;
  const joinAtSec = 1_000;
  const renameAtSec = 1_120;

  it("is red when becameCurrentAtSec equals the rename block (planted stamp)", () => {
    assert.notEqual(renameAtSec, joinAtSec);
    assert.throws(
      () =>
        assertListedUriBecameCurrentAt(
          { uri, becameCurrentAtSec: renameAtSec },
          uri,
          joinAtSec,
        ),
      (err: unknown) =>
        err instanceof assert.AssertionError &&
        /becameCurrentAtSec/.test(String(err.message)),
    );
  });

  it("is green when becameCurrentAtSec equals the join time", () => {
    assertListedUriBecameCurrentAt(
      { uri, becameCurrentAtSec: joinAtSec },
      uri,
      joinAtSec,
    );
  });
});
