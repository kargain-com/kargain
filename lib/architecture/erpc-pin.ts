/**
 * Sole owner: eRPC image pin for the Ponder RPC proxy (ADR 0022).
 * Implementation Compose and the ADR evidence harness read version + digest here.
 */

/** Reviewed release tag of https://github.com/erpc/erpc (Apache-2.0). */
export const ERPC_VERSION = "0.6.0" as const;

/** Image repository on GHCR. */
export const ERPC_IMAGE_REPOSITORY = "ghcr.io/erpc/erpc" as const;

/**
 * OCI **index** digest of {@link ERPC_IMAGE_REPOSITORY}:{@link ERPC_VERSION}
 * from `docker buildx imagetools inspect` (2026-12-17). Platform manifests
 * differ (e.g. linux/amd64 `sha256:bd3e6316…`); Compose resolves the index.
 */
export const ERPC_IMAGE_DIGEST =
  "sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d" as const;

/** SPDX license of the eRPC project at the pinned tag. */
export const ERPC_LICENSE_SPDX = "Apache-2.0" as const;

/** Fully qualified image reference with digest (tag is informational only). */
export function erpcImageRef(): string {
  return `${ERPC_IMAGE_REPOSITORY}@${ERPC_IMAGE_DIGEST}`;
}

/** Tag reference used when pulling before digest verification. */
export function erpcImageTagRef(): string {
  return `${ERPC_IMAGE_REPOSITORY}:${ERPC_VERSION}`;
}
