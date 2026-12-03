/** Extra bytes reserved for bundle overhead when estimating deposit size. */
export const BUNDLE_OVERHEAD_BYTES = 16_384;

/** Banner / preflight byte estimate (advisory; job quotes signed sizes). */
export function estimateStorageUploadBytes(totalFileBytes: number): number {
  return Math.ceil(totalFileBytes * 1.15) + BUNDLE_OVERHEAD_BYTES;
}

export function sumFileBytes(files: Pick<File, "size">[]): number {
  return files.reduce((sum, file) => sum + file.size, 0);
}

export function formatUploadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
