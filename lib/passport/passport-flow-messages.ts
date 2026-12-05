export type PassportFlowContext = "create" | "edit";

export type EditPhase = "idle" | "uploading" | "saving" | "confirming" | "success";

export const VERIFIED_ANCHOR_WARNING =
  "This passport is verified. Anchor field changes will reset verification to unverified.";

export function editPhaseLabel(phase: EditPhase): string {
  switch (phase) {
    case "uploading":
      return "Uploading…";
    case "saving":
      return "Saving…";
    case "confirming":
      return "Confirming…";
    case "success":
      return "Saved";
    default:
      return "Save changes";
  }
}

export function editUploadStarting(): string {
  return "Starting upload…";
}

export function editConfirming(): string {
  return "Confirming…";
}

export function editConfirmingOnChain(chainName: string): string {
  return `Confirming on ${chainName}…`;
}

export function editSavingOnChain(): string {
  return "Saving on-chain…";
}

export const EDIT_SUCCESS_TITLE = "Changes saved";

export function editSuccessBody(opts: { hadVerificationReset: boolean }): string {
  if (opts.hadVerificationReset) {
    return "Your passport was updated. Anchor fields changed, so verification status is now unverified.";
  }
  return "Your passport was updated with the latest metadata and photos.";
}

export const EDIT_INDEXER_SYNC_HINT =
  "Marketplace and profile views may take a moment to reflect your latest changes while the indexer catches up.";

export const INDEXER_SYNC_DETAIL_HINT =
  "Syncing passport history from the indexer…";

export function uploadProgressSubtitle(context: PassportFlowContext): string {
  const cap = "Each photo is optimized to WebP (up to 100 KB) before upload.";
  const storage =
    "Storage may require a separate testnet ETH deposit to Turbo (our storage provider) from your wallet — that is not mint gas.";
  if (context === "edit") {
    return `Only new photos are uploaded. ${cap} ${storage}`;
  }
  return `${cap} ${storage}`;
}

/** Elapsed wait for a storage deposit credit (seconds / minutes). */
export function formatUploadCreditWaitElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/**
 * Primary line while the upload job waits on a pending Turbo deposit.
 * `awaited` comes from the deposit owner; the credit holder is Turbo.
 */
export function uploadCreditWaitPrimary(
  awaited:
    | "chain_confirmation"
    | "service_acknowledgement"
    | "service_not_seen",
): string {
  switch (awaited) {
    case "chain_confirmation":
      return "Deposit sent. Waiting for on-chain confirmation…";
    case "service_not_seen":
      return "Deposit sent. Waiting for Turbo to see the transaction…";
    case "service_acknowledgement":
      return "Deposit sent. Waiting for Turbo to credit it…";
  }
}

/** Sole chrome sentence for photo optimize failure — never Error.message. */
export function passportImageOptimizeErrorMessage(_err?: unknown): string {
  return "Could not optimize one or more photos. Try different images.";
}

export function preflightPhotoCountLabel(context: PassportFlowContext, count: number, totalBytes: string): string {
  const noun = count === 1 ? "photo" : "photos";
  if (context === "edit") {
    return `${count} new ${noun} · ${totalBytes} optimized`;
  }
  return `${count} ${noun} · ${totalBytes} optimized`;
}
