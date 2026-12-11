import {
  buildKarProMetadataJson,
  parseKarProMetadataJson,
  type KarProProfileFields,
} from "@/lib/kar-pro/kar-pro-metadata";
import {
  kargainStorageTags,
  resolveStorageUploadSession,
  runStorageUploadJob,
  storageMetadataItemFromJson,
  type StorageUploadWalletArgs,
} from "@/lib/storage/storage-upload";

const KAR_PRO_METADATA_TAGS = kargainStorageTags({
  type: "kar-pro-metadata",
  version: "1.0",
});

export async function uploadKarProMetadata(
  fields: KarProProfileFields,
  args: StorageUploadWalletArgs,
): Promise<string> {
  const body = buildKarProMetadataJson(fields);
  const metadata = parseKarProMetadataJson(body);
  if (!metadata) throw new Error("Invalid metadata.");
  const session = resolveStorageUploadSession(args);
  const result = await runStorageUploadJob({
    session,
    buildItems: () => [
      storageMetadataItemFromJson(metadata, KAR_PRO_METADATA_TAGS),
    ],
  });
  const uri = result.uris[0];
  if (uri == null) throw new Error("Upload failed.");
  return uri;
}
