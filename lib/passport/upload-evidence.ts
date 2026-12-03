import {
  kargainStorageTags,
  resolveStorageUploadSession,
  runStorageUploadJob,
  storageItemFromFile,
  type StorageUploadWalletArgs,
} from "@/lib/storage/storage-upload";

const EVIDENCE_TAGS = kargainStorageTags({ type: "passport-evidence" });

export async function uploadEvidenceFile(
  file: File,
  args: StorageUploadWalletArgs,
): Promise<string> {
  const session = resolveStorageUploadSession(args);
  const item = await storageItemFromFile(file, EVIDENCE_TAGS);
  const result = await runStorageUploadJob({
    session,
    buildItems: () => [item],
  });
  const uri = result.uris[0];
  if (uri == null) throw new Error("Upload failed.");
  return uri;
}
