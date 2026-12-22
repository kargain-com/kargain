/**
 * Rewrite the manifest literal of `lib/history-archive/manifest.ts`. Only the
 * literal changes; the types and the cut lookup stay byte-identical.
 */
import type { HistoryArchiveManifest } from "../../lib/history-archive/manifest.ts";

export const HISTORY_ARCHIVE_MANIFEST_PATH = "lib/history-archive/manifest.ts";

const LITERAL_HEAD = "export const HISTORY_ARCHIVE_MANIFEST: HistoryArchiveManifest = ";

export function renderManifestModule(source: string, manifest: HistoryArchiveManifest): string {
  const at = source.indexOf(LITERAL_HEAD);
  if (at < 0 || source.indexOf(LITERAL_HEAD, at + 1) >= 0) {
    throw new Error(`${HISTORY_ARCHIVE_MANIFEST_PATH}: expected one manifest literal`);
  }
  return `${source.slice(0, at)}${LITERAL_HEAD}${JSON.stringify(manifest, null, 2)};\n`;
}
