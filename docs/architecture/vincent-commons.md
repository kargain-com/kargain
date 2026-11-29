# Vincent Commons

Verifier-governed advisory dataset pipeline: individual publication, post-publication confirmation, client acceptance bar. Normative claim / attestation / epoch wire formats live in the public Vincent protocol ([Vincent protocol v1.2](https://github.com/kargain-com/vincent/blob/30b8b3fe1f7c74c72ed31d380f83322abcf2cb08/docs/PROTOCOL.md)); this document is the Kargain product design for the units cited in code.

Owner modules: [`lib/vincent-commons/`](../../lib/vincent-commons/), CLIs under `scripts/vincent-*.ts`, dataset pin [`lib/passport/vincent-dataset.ts`](../../lib/passport/vincent-dataset.ts). UI contract: [design-spec KarPro Commons](../design-spec.md).

## Design

Any active KarPro verifier publishes independently on their own per-publisher registry chain. Other active verifiers confirm after the fact. The app accepts an epoch only when it clears the [F-4](#f-4) acceptance bar. No shared treasury and no pre-publication gate sit on the critical path.

Roles: contributor (passport data) → deriver (pure function) → reviewer (active verifier attestations) → publisher (any active verifier) → confirmer (rebuilt attestation).

## Units

<a id="f-1"></a>

### F-1 — Derivation

Pure `derive(chain state, Arweave metadata) → claim fact cores[]`. Same inputs reproduce byte-identical `claimHash`es. Input gate: passports with on-chain `status == VERIFIED`. Only Vincent-relevant VIN fields; no per-car history as claim evidence. Implementation: [`lib/vincent-commons/derive-claims.ts`](../../lib/vincent-commons/derive-claims.ts), CLI `scripts/vincent-derive.ts`.

<a id="f-2"></a>

### F-2 — Review queue

Commons queue in the KarPro hub: candidate claims, one-signature accept/reject as protocol attestations over Nostr transport. Review policy (declared per manifest): `minAccepts = 1` when the acceptor is the verifier of record of a source passport; otherwise `minAccepts = 2` independent; any reject freezes the claim. Optimistic window before epoch inclusion. Implementation: [`lib/vincent-commons/queue.ts`](../../lib/vincent-commons/queue.ts), [`review.ts`](../../lib/vincent-commons/review.ts), KarPro Commons UI.

<a id="f-2-1"></a>

### F-2.1 — Document-based WMI proposals

Unknown WMIs cannot be derived from observation alone. A verifier who sighted a document (CoC / registration / type approval) authors a `wmi` fact core as a Nostr kind **31861** claim proposal (`d` = claimHash). Inclusion needs the proposer's endorse plus at least one independent accept. The document itself is never uploaded. Implementation: [`lib/vincent-commons/wmi-claim.ts`](../../lib/vincent-commons/wmi-claim.ts), [`lib/nostr/commons-claims.ts`](../../lib/nostr/commons-claims.ts).

<a id="f-2-2"></a>

### F-2.2 — Publishers panel

Read-only Commons governance surface: per-verifier epoch chains from the registry, pinned dataset readout, role explainer. No treasury card. Implementation: [`lib/vincent-commons/registry-panel.ts`](../../lib/vincent-commons/registry-panel.ts).

<a id="f-3"></a>

### F-3 — Individual publisher tooling

Assembler + confirm CLI usable by every active verifier; first individually published epochs on commercial testnets. Split into [F-3a](#f-3a) (assemble) and [F-3c](#f-3c) (confirm); publish rails live in the Vincent repo.

<a id="f-3a"></a>

### F-3a — Epoch-batch assembler

Offline assembler: inject relay queries, attested kind-0 resolution, and `isActiveVerifier` reads; emit the accepted claim set for compilation. Gate order matches the F-2 UI: review signature → attested Nostr binding (gate 1) → `isActiveVerifier`. **tMet** is the smallest `created_at` such that standing accepts satisfy the F-2 threshold; a claim is includable iff the threshold is met, there is no standing reject, and `now ≥ tMet + window`. Future-dated events are dropped. Implementation: [`lib/vincent-commons/assemble.ts`](../../lib/vincent-commons/assemble.ts), CLI `scripts/vincent-assemble.ts`.

**Nostr identity rotation:** when a verifier rotates their attested Nostr key, standing verdicts under the old binding stop counting until they re-attest (same consequence as assembler gate 1). Explained at the call site in `assemble.ts`.

<a id="f-3c"></a>

### F-3c — Epoch confirmation

Pure rebuild gate + CLI: read the epoch from the registry, verify hashes, rebuild via the Vincent compiler, and only then sign a rebuilt confirmation document (Nostr kind **31862**). Implementation: [`lib/vincent-commons/confirm-epoch.ts`](../../lib/vincent-commons/confirm-epoch.ts), [`confirmation.ts`](../../lib/vincent-commons/confirmation.ts), CLI `scripts/vincent-confirm.ts`.

<a id="f-4"></a>

### F-4 — Acceptance bar, publisher registry, dataset switch

Client policy: accept an epoch iff the publisher is an active verifier at the anchor block, the manifest and lineage are valid, the claim set complies with the declared review policy, and there are enough independent rebuilt confirmations (`minIndependentConfirmations` in the pinned descriptor — 1 on Base Sepolia validation, ≥2 on mainnet). Among qualifying epochs, prefer the most-confirmed root (tie → earliest anchor). Publisher discovery = active verifier set with `epochCount > 0`. The pinned dataset switch is a recorded maintainer edit of [`lib/passport/vincent-dataset.ts`](../../lib/passport/vincent-dataset.ts) after a qualifying live epoch. Implementation: [`lib/vincent-commons/acceptance.ts`](../../lib/vincent-commons/acceptance.ts), [`registry-config.ts`](../../lib/vincent-commons/registry-config.ts).

## Threat note (assembly)

Colluding active verifiers can backdate `created_at` to burn through the optimistic window. Same posture as advisory decode plus the F-4 acceptance bar and competing publisher chains; relay first-seen hardening is out of scope here.
