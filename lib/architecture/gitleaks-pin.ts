/**
 * Sole owner: gitleaks release pin for the CI secret scan.
 * `.github/workflows/ci.yml` cannot import TypeScript, so it holds a recorded
 * co-holder copy of the version and digest; `test/provider-registry-policy.test.ts`
 * keeps the two equal.
 */

export const GITLEAKS_VERSION = "8.30.1" as const;

/** sha256 of the linux x64 archive for v{@link GITLEAKS_VERSION}. */
export const GITLEAKS_LINUX_X64_SHA256 =
  "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" as const;

export const GITLEAKS_RELEASE_DOWNLOAD_BASE =
  "https://github.com/gitleaks/gitleaks/releases/download" as const;

export const GITLEAKS_LINUX_X64_ARCHIVE =
  `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz` as const;

export const GITLEAKS_RELEASE_DOWNLOAD_URL =
  `${GITLEAKS_RELEASE_DOWNLOAD_BASE}/v${GITLEAKS_VERSION}/${GITLEAKS_LINUX_X64_ARCHIVE}` as const;
