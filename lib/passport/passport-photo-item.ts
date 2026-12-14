/**
 * Sole description of a passport photo storage item: content type and tags.
 * The encoder, the upload path and the signed-size bound all read this.
 */

import { PASSPORT_IMAGE_TARGET_MAX_BYTES } from "@/lib/passport/passport-image-encode-plan";
import {
  kargainStorageTags,
  measureSignedStorageItemBytes,
  type StorageTag,
  type StorageUploadItem,
} from "@/lib/storage/storage-upload";

export const PASSPORT_PHOTO_CONTENT_TYPE = "image/webp" as const;

export const PASSPORT_PHOTO_STORAGE_TAGS: readonly StorageTag[] =
  kargainStorageTags({ type: "passport-photo" });

/** Encoder ceiling payload as a storage item — same shape as a product photo. */
export function passportPhotoStorageItem(
  data: Uint8Array = new Uint8Array(PASSPORT_IMAGE_TARGET_MAX_BYTES),
): StorageUploadItem {
  return {
    data,
    contentType: PASSPORT_PHOTO_CONTENT_TYPE,
    tags: [...PASSPORT_PHOTO_STORAGE_TAGS],
  };
}

/**
 * Max signed byte length of a passport photo at the encoder ceiling — derived
 * from this item builder and the upload owner's photo signer path.
 */
export async function maxSignedPassportPhotoBytes(): Promise<number> {
  return measureSignedStorageItemBytes(passportPhotoStorageItem());
}
