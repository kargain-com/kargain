/**
 * Contract-legal event sequences for ADR 0021 rule enumeration.
 *
 * Verifier (KarProPass + KarProStaking):
 * - ProPassMinted is always followed by VerifierJoined in the same transaction.
 * - ProfileUpdated requires an active pass (NotHolder otherwise).
 * - After burn/leave, only a remint (Minted+Joined) can restore the row.
 *
 * Passport: up to six events; after the first URI is set, later events choose
 * same URI or one other of the three (covers §b without a 3^n explosion).
 *
 * Every start index is applied by the suite (observed window = suffix).
 */

import {
  URIS,
  type PassportEvent,
  type VerifierEvent,
} from "./uri-became-current-port.ts";

type Presence = "none" | "active" | "inactive";

/** Mint+Join pair at one block time (same transaction). */
function mintJoinPair(
  uriIndex: number,
  step: number,
): [VerifierEvent, VerifierEvent] {
  const t = BigInt(1000 + step * 10);
  const uri = URIS[uriIndex % URIS.length]!;
  return [
    {
      kind: "ProPassMinted",
      uri,
      category: 5,
      name: `n${step}`,
      t,
    },
    { kind: "VerifierJoined", t },
  ];
}

function profileEvent(uriIndex: number, step: number): VerifierEvent {
  return {
    kind: "ProfileUpdated",
    uri: URIS[uriIndex % URIS.length]!,
    category: 5,
    name: `n${step}`,
    t: BigInt(1000 + step * 10),
  };
}

/**
 * Sequences of length 1..maxLen that the contracts can emit.
 * Mint+Join counts as two events (same timestamp).
 */
export function* legalVerifierSequences(
  maxLen = 6,
): Generator<VerifierEvent[]> {
  function* walk(
    prefix: VerifierEvent[],
    presence: Presence,
  ): Generator<VerifierEvent[]> {
    if (prefix.length > 0) yield prefix.slice();
    if (prefix.length >= maxLen) return;

    const step = prefix.length;

    if (presence === "none" || presence === "inactive") {
      if (prefix.length + 2 > maxLen) return;
      for (let ui = 0; ui < 3; ui++) {
        const [mint, join] = mintJoinPair(ui, step);
        prefix.push(mint, join);
        yield* walk(prefix, "active");
        prefix.pop();
        prefix.pop();
      }
      return;
    }

    // active: ProfileUpdated (3 URIs), Leave, Burn — not Mint alone
    for (let ui = 0; ui < 3; ui++) {
      prefix.push(profileEvent(ui, step));
      yield* walk(prefix, "active");
      prefix.pop();
    }
    prefix.push({
      kind: "VerifierLeft",
      t: BigInt(1000 + step * 10),
    });
    yield* walk(prefix, "inactive");
    prefix.pop();

    prefix.push({
      kind: "ProPassBurned",
      t: BigInt(1000 + step * 10),
    });
    yield* walk(prefix, "inactive");
    prefix.pop();
  }

  yield* walk([], "none");
}

function passportUriChoices(
  currentUriIndex: number | null,
): number[] {
  if (currentUriIndex == null) return [0, 1, 2];
  // Same URI, or the next of the three (other value).
  return [currentUriIndex, (currentUriIndex + 1) % 3];
}

export function* legalPassportSequences(
  maxLen = 6,
): Generator<PassportEvent[]> {
  const kinds: Array<"Mint" | "URIUpdated" | "BridgeArrival"> = [
    "Mint",
    "URIUpdated",
    "BridgeArrival",
  ];

  function* walk(
    prefix: PassportEvent[],
    hasRow: boolean,
    currentUriIndex: number | null,
  ): Generator<PassportEvent[]> {
    if (prefix.length > 0) yield prefix.slice();
    if (prefix.length >= maxLen) return;

    for (const kind of kinds) {
      if (kind === "URIUpdated" && !hasRow) continue;
      for (const ui of passportUriChoices(currentUriIndex)) {
        const t = BigInt(2000 + prefix.length * 10);
        prefix.push({ kind, uri: URIS[ui]!, t });
        yield* walk(prefix, true, ui);
        prefix.pop();
      }
    }
  }

  yield* walk([], false, null);
}
