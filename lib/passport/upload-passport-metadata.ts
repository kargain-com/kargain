import { PASSPORT_PHOTO_STORAGE_TAGS } from "@/lib/passport/passport-photo-item";
import {
  formatStorageUploadError,
  kargainStorageTags,
  resolveStorageUploadSession,
  runStorageUploadJob,
  storageItemFromFile,
  storageMetadataItemFromJson,
  type StorageTag,
  type StorageUploadJobPorts,
  type StorageUploadProgress,
  type StorageUploadWalletArgs,
} from "@/lib/storage/storage-upload";
import type { Wallet } from "@wallet-standard/base";
import type { ActiveAccount } from "@/lib/web3/active-account";

export type { StorageTag, StorageUploadWalletArgs };

export type UploadProgress = StorageUploadProgress;

const METADATA_TAGS: StorageTag[] = kargainStorageTags({
  type: "passport-metadata",
  version: "1.1",
});

/** Sole passport upload error sentence owner — delegates to the storage upload owner. */
export function formatPassportUploadError(err: unknown): string {
  return formatStorageUploadError(err);
}

/**
 * One passport action = one upload job: photo items (optional, throwaway-
 * signed, free) and the user-signed metadata are signed first; only paid
 * user-signed items may deposit. `buildMetadata` receives the photo URIs of
 * the newly uploaded files, in upload order.
 */
export async function uploadPassportToStorage(params: {
  newPhotoFiles: File[];
  buildMetadata: (uploadedNewPhotoUris: string[]) => Record<string, unknown>;
  account: ActiveAccount;
  evmSignMessage?: StorageUploadWalletArgs["evmSignMessage"];
  svmWallet?: Wallet | null;
  depositPorts: StorageUploadWalletArgs["depositPorts"];
  onProgress?: (progress: UploadProgress) => void;
  jobPorts?: StorageUploadJobPorts;
  signal?: AbortSignal;
}): Promise<string> {
  const session = resolveStorageUploadSession({
    account: params.account,
    evmSignMessage: params.evmSignMessage,
    svmWallet: params.svmWallet,
    depositPorts: params.depositPorts,
  });
  const photos = await Promise.all(
    params.newPhotoFiles.map((file) =>
      storageItemFromFile(file, PASSPORT_PHOTO_STORAGE_TAGS),
    ),
  );
  const result = await runStorageUploadJob({
    session,
    photos,
    buildItems: (photoUris) => [
      storageMetadataItemFromJson(params.buildMetadata(photoUris), METADATA_TAGS),
    ],
    onProgress: params.onProgress,
    signal: params.signal,
    ports: params.jobPorts,
  });
  const metadataUri = result.uris[0];
  if (metadataUri == null) throw new Error("Upload failed.");
  return metadataUri;
}
