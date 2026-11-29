/**
 * Sole owner: Agave / solana-cli release pin for CI and contributor installs.
 * svm/README.md points here — do not restate the version elsewhere as a second source.
 */

export const AGAVE_VERSION = "4.3.0-beta.2" as const;

/** Linux x64 release archive name under the Agave GitHub release. */
export const AGAVE_LINUX_X64_ARCHIVE =
  "solana-release-x86_64-unknown-linux-gnu.tar.bz2" as const;

/** sha256 of {@link AGAVE_LINUX_X64_ARCHIVE} for v{@link AGAVE_VERSION}. */
export const AGAVE_LINUX_X64_SHA256 =
  "cb6920110175b58fc59fc66fe45db0d632dff31299eea78db8179ddee6acf042" as const;

export const AGAVE_RELEASE_DOWNLOAD_URL =
  `https://github.com/anza-xyz/agave/releases/download/v${AGAVE_VERSION}/${AGAVE_LINUX_X64_ARCHIVE}` as const;

/**
 * platform-tools version directory under `~/.cache/solana/` (SBF rustc).
 * Cache keys for CI must derive from {@link AGAVE_VERSION} + this value.
 */
export const AGAVE_PLATFORM_TOOLS_VERSION = "v1.56" as const;

/** Cache key fragment for platform-tools — never includes svm/target/deploy*. */
export function agavePlatformToolsCacheKey(): string {
  return `agave-${AGAVE_VERSION}-platform-tools-${AGAVE_PLATFORM_TOOLS_VERSION}`;
}
