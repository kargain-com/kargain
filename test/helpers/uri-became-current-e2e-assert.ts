/**
 * Single-read assert for ADR 0021 e2e: after the indexer has observed the
 * profile event, listed `becameCurrentAtSec` must equal the expected join or
 * new-URI time (never polled toward that time).
 */

import assert from "node:assert/strict";

export function assertListedUriBecameCurrentAt(
  listed: { uri: string; becameCurrentAtSec: number | null } | undefined,
  uri: string,
  expectedAtSec: number,
): void {
  assert.ok(listed, `listPendingUris must include ${uri}`);
  assert.equal(
    listed.becameCurrentAtSec,
    expectedAtSec,
    `becameCurrentAtSec for ${uri}`,
  );
}
