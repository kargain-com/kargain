/**
 * Enumerate legal verifier / passport event sequences for ADR 0021 rule checks.
 * Up to six events over three URI values; every start index of the window.
 *
 * Verifier model matches ADR 0021 Context 7: mint establishes the row, then
 * join / profile update / leave (and burn, which keeps the URI).
 */

import {
  URIS,
  type PassportEvent,
  type VerifierEvent,
} from "./uri-became-current-port.ts";

type RowPresence = "active" | "inactive";

/** Suffix events after an initial ProPassMinted. */
function suffixVerifierEvents(step: number): VerifierEvent[] {
  const t = BigInt(1000 + step * 10);
  return [
    { kind: "VerifierJoined", t },
    { kind: "VerifierLeft", t },
    { kind: "ProPassBurned", t },
    {
      kind: "ProfileUpdated",
      uri: URIS[0],
      category: 5,
      name: `n${step}`,
      t,
    },
    {
      kind: "ProfileUpdated",
      uri: URIS[1],
      category: 5,
      name: `n${step}`,
      t,
    },
    {
      kind: "ProfileUpdated",
      uri: URIS[2],
      category: 5,
      name: `n${step}`,
      t,
    },
    {
      kind: "ProPassMinted",
      uri: URIS[0],
      category: 5,
      name: `n${step}`,
      t,
    },
    {
      kind: "ProPassMinted",
      uri: URIS[1],
      category: 5,
      name: `n${step}`,
      t,
    },
    {
      kind: "ProPassMinted",
      uri: URIS[2],
      category: 5,
      name: `n${step}`,
      t,
    },
  ];
}

function applyPresence(
  presence: RowPresence,
  event: VerifierEvent,
): RowPresence {
  switch (event.kind) {
    case "ProPassMinted":
    case "VerifierJoined":
    case "ProfileUpdated":
      return "active";
    case "ProPassBurned":
    case "VerifierLeft":
      return "inactive";
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

/**
 * Sequences: initial mint (each of 3 URIs) + up to 5 suffix events.
 * Yields full sequences of length 1..6.
 */
export function* legalVerifierSequences(
  maxSuffix = 5,
): Generator<VerifierEvent[]> {
  for (let mintUri = 0; mintUri < 3; mintUri++) {
    const mint: VerifierEvent = {
      kind: "ProPassMinted",
      uri: URIS[mintUri]!,
      category: 5,
      name: "mint",
      t: 100n,
    };

    function* walk(
      prefix: VerifierEvent[],
      presence: RowPresence,
    ): Generator<VerifierEvent[]> {
      yield prefix.slice();
      if (prefix.length >= 1 + maxSuffix) return;

      const step = prefix.length;
      for (const event of suffixVerifierEvents(step)) {
        // Join/profile on inactive still legal (handlers no-op or conflict mint).
        prefix.push(event);
        yield* walk(prefix, applyPresence(presence, event));
        prefix.pop();
      }
    }

    yield* walk([mint], "active");
  }
}

export function* legalPassportSequences(
  maxLen = 4,
): Generator<PassportEvent[]> {
  const kinds: Array<"Mint" | "URIUpdated" | "BridgeArrival"> = [
    "Mint",
    "URIUpdated",
    "BridgeArrival",
  ];

  function* walk(
    prefix: PassportEvent[],
    hasRow: boolean,
  ): Generator<PassportEvent[]> {
    if (prefix.length > 0) yield prefix.slice();
    if (prefix.length >= maxLen) return;

    for (const kind of kinds) {
      if (kind === "URIUpdated" && !hasRow) continue;
      for (let ui = 0; ui < 3; ui++) {
        const t = BigInt(2000 + prefix.length * 10);
        const event: PassportEvent = {
          kind,
          uri: URIS[ui]!,
          t,
        };
        prefix.push(event);
        yield* walk(prefix, true);
        prefix.pop();
      }
    }
  }

  yield* walk([], false);
}
