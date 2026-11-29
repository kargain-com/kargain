/**
 * Sole owner: Postgres image reference for local Docker harnesses (e2e + svm-ingest).
 * Digest-pinned so CI and contributors pull the same bytes.
 */

/** Tag without digest (human label). */
export const POSTGRES_IMAGE_TAG = "postgres:16-alpine" as const;

/** Image digest (sha256 hex, no `sha256:` prefix). */
export const POSTGRES_IMAGE_DIGEST =
  "f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d" as const;

/** Full reference harnesses pass to `docker run`. */
export const POSTGRES_IMAGE =
  `${POSTGRES_IMAGE_TAG}@sha256:${POSTGRES_IMAGE_DIGEST}` as const;
