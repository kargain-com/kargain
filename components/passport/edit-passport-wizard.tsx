"use client";

import {
  isAccountConnected,
  useActiveAccount,
} from "@/hooks/use-active-account";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk, wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";
import { useSetPassportUri } from "@/hooks/use-set-passport-uri";

import Link from "next/link";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSignMessage } from "wagmi";

import { PassportMetadataFields } from "@/components/passport/passport-metadata-fields";
import { MetadataChangeConfirmDialog } from "@/components/passport/metadata-change-confirm-dialog";
import { PassportEditSuccessBanner } from "@/components/passport/passport-edit-success-banner";
import { PassportIndexerSyncBanner } from "@/components/passport/passport-indexer-sync-banner";
import { PassportUploadPreflightBanner } from "@/components/passport/passport-upload-preflight-banner";
import { PassportUploadProgressPanel } from "@/components/passport/passport-upload-progress";
import { PassportIdLabel } from "@/components/passport/passport-id-label";
import { PhotoDropZone } from "@/components/passport/photo-drop-zone";
import { PhotoThumbGrid } from "@/components/passport/photo-thumb-grid";
import { Button } from "@/components/ui/button";
import { TxWriteRefusal } from "@/components/shell/tx-write-refusal";
import { StorageDepositDisclosureDialog } from "@/components/storage/storage-deposit-disclosure-dialog";
import { useStorageDepositPorts } from "@/hooks/use-storage-deposit-ports";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { useWalletAccountKind } from "@/hooks/use-wallet-account-kind";
import { isHeicFile } from "@/lib/passport/compress-passport-image";
import {
  buildMetadataWireForEdit,
  formInputToMetadataPreview,
} from "@/lib/passport/build-metadata-json";
import {
  diffPassportMetadata,
  hasAnchorChanges,
} from "@/lib/passport/metadata-diff";
import {
  formatMetadataDiffForDisplay,
  type MetadataDiffDisplay,
  type PhotoDisplayContext,
} from "@/lib/passport/format-metadata-diff-display";
import { MAX_PHOTOS } from "@/lib/passport/metadata-constants";
import {
  initialEditFormState,
  metadataToFormInput,
  normalizeVin,
  validateCreateFormInput,
  type PassportCreateFormErrors,
  type PassportEditFormInput,
  type PassportFormFieldKey,
  type PassportMetadata,
} from "@/lib/passport/metadata-schema";
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";
import {
  editConfirming,
  editConfirmingOnChain,
  editPhaseLabel,
  editSavingOnChain,
  editUploadStarting,
  passportImageOptimizeErrorMessage,
  VERIFIED_ANCHOR_WARNING,
  type EditPhase,
} from "@/lib/passport/passport-flow-messages";
import {
  passportEditSwitchPrompt,
  passportEditWritePrepRefusalMessage,
  preparePassportEditWrite,
} from "@/lib/passport/prepare-passport-edit-write";
import type { PassportStatus } from "@/lib/types/ponder";
import {
  formatPassportUploadError,
  uploadPassportToStorage,
  type UploadProgress,
} from "@/lib/passport/upload-passport-metadata";
import { processPassportPhotoFiles } from "@/lib/passport/process-passport-photo-files";
import { reorderArrayItem } from "@/lib/reorder-array";
import { parseMediaReference } from "@/lib/storage/media-reference";
import { commercialNetworkLabel } from "@/lib/web3/chain-selector-state";
import { txWriteAvailability } from "@/lib/web3/tx-write-availability";

type EditPhotoItem =
  | { id: string; kind: "existing"; uri: string }
  | { id: string; kind: "new"; file: File };

function initialEditPhotos(uris: string[]): EditPhotoItem[] {
  return uris.map((uri) => ({ id: uri, kind: "existing", uri }));
}

type Props = {
  tokenId: string;
  chainId: number;
  status: PassportStatus;
  /** Null when Arweave metadata is unavailable — empty form, ownership-first save. */
  initialMetadata: PassportMetadata | null;
  existingPhotoUris: string[];
};

export function EditPassportWizard({
  tokenId,
  chainId,
  status,
  initialMetadata,
  existingPhotoUris,
}: Props) {
  const { account, switchChain, signingBinding, svmWallet } = useActiveAccount();
  const { ports: depositPorts, disclosure: depositDisclosure } =
    useStorageDepositPorts(svmWallet);
  const { evmSignMessage } = depositPorts;
  const writeAvail = txWriteAvailability(account, chainId);
  const connector = signingBinding.ok ? signingBinding.connector : undefined;
  const evmAddress = signingBinding.ok ? signingBinding.address : undefined;
  const switchPrompt = passportEditSwitchPrompt(account, chainId);

  const { signMessageAsync } = useSignMessage();
  const {
    setPassportUri,
    isPending,
    reset: resetWrite,
  } = useSetPassportUri();
  const {
    runTx,
    phase: txPhase,
    error: txError,
    syncLagged,
  } = useTxSync(chainId);
  const wagmiChain = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmiChain);
  const eip155 = eip155WhenWagmiOk(wagmiChain);
;
  const { kind: accountKind, isLoading: isLoadingAccountKind } = useWalletAccountKind(
    evmAddress,
    connector,
  );

  const initial = initialEditFormState(initialMetadata);
  const [baselineMetadata, setBaselineMetadata] = useState(initial.baseline);
  const [passportStatus, setPassportStatus] = useState(status);
  const [form, setForm] = useState<PassportEditFormInput>(() => initial.form);
  const [photos, setPhotos] = useState<EditPhotoItem[]>(() =>
    initialEditPhotos(
      existingPhotoUris.length > 0 ? existingPhotoUris : initial.photoUris,
    ),
  );
  const [errors, setErrors] = useState<PassportCreateFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingDisplay, setPendingDisplay] = useState<MetadataDiffDisplay | null>(null);
  const [phase, setPhase] = useState<EditPhase>("idle");
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [isOptimizingPhotos, setIsOptimizingPhotos] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [hadVerificationReset, setHadVerificationReset] = useState(false);

  const blobPreviewSrcs = useMemo(
    () =>
      photos.map((item) =>
        item.kind === "new" ? URL.createObjectURL(item.file) : null,
      ),
    [photos],
  );

  useEffect(() => {
    return () => {
      for (const src of blobPreviewSrcs) {
        if (src != null) URL.revokeObjectURL(src);
      }
    };
  }, [blobPreviewSrcs]);

  const clearSuccessState = useCallback(() => {
    setShowSuccess(false);
    setPhase((current) => (current === "success" ? "idle" : current));
  }, []);

  const updateField = useCallback(
    (key: PassportFormFieldKey, value: string) => {
      clearSuccessState();
      setForm((prev) => ({
        ...prev,
        [key]: key === "vin" ? normalizeVin(value) : value,
      }));
      setErrors((prev) => ({ ...prev, [key]: undefined }));
    },
    [clearSuccessState],
  );

  const newPhotosForPreflight = useMemo(
    () =>
      photos
        .filter((item): item is Extract<EditPhotoItem, { kind: "new" }> => item.kind === "new")
        .map((item) => item.file),
    [photos],
  );

  const onPhotosSelected = (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    clearSuccessState();
    const incoming = list.filter(
      (f) => f.type.startsWith("image/") || isHeicFile(f),
    );
    const remaining = MAX_PHOTOS - photos.length;
    if (remaining <= 0) return;

    const batch = incoming.slice(0, remaining);
    if (batch.length === 0) return;

    setIsOptimizingPhotos(true);
    setFormError(null);

    void processPassportPhotoFiles(batch)
      .then((optimized) => {
        setPhotos((prev) => {
          const total = prev.length + optimized.length;
          if (total > MAX_PHOTOS) {
            setFormError(`Maximum ${MAX_PHOTOS} photos allowed.`);
            return prev;
          }
          return [
            ...prev,
            ...optimized.map((file) => ({ id: nanoid(), kind: "new" as const, file })),
          ];
        });
      })
      .catch((err) => {
        setFormError(passportImageOptimizeErrorMessage(err));
      })
      .finally(() => {
        setIsOptimizingPhotos(false);
      });
  };

  const removePhoto = (index: number) => {
    clearSuccessState();
    setPhotos((prev) => prev.filter((_, i) => i !== index));
  };

  const reorderPhoto = (fromIndex: number, toIndex: number) => {
    clearSuccessState();
    setPhotos((prev) => reorderArrayItem(prev, fromIndex, toIndex));
  };

  const photoDisplayContext = useMemo((): PhotoDisplayContext => ({
    resolveThumb: (_uri, index) => {
      const item = photos[index];
      if (!item) return null;
      if (item.kind === "existing") {
        return {
          kind: "remote",
          reference: parseMediaReference(item.uri, chainId),
          alt: "Existing photo",
        };
      }
      const src = blobPreviewSrcs[index];
      if (src == null) return null;
      return { kind: "blob", src, alt: item.file.name };
    },
  }), [photos, blobPreviewSrcs, chainId]);
  const computeVerificationReset = useCallback((): boolean => {
    const previewPhotoUris = photos.map((item) =>
      item.kind === "existing" ? item.uri : `new:${item.id}`,
    );
    const afterMetadata = formInputToMetadataPreview(form, previewPhotoUris, {
      createdAt: baselineMetadata.createdAt,
      updatedAt: new Date().toISOString(),
    });
    const diff = diffPassportMetadata(baselineMetadata, afterMetadata);
    return passportStatus === "VERIFIED" && hasAnchorChanges(diff);
  }, [baselineMetadata, form, passportStatus, photos]);

  const executeSave = async () => {
    if (!isAccountConnected(account)) return;

    const hadVerificationResetOnSave = computeVerificationReset();

    setPhase("uploading");
    setFormError(null);
    setUploadProgress(null);
    setShowSuccess(false);

    try {
      const prep = await preparePassportEditWrite({
        account,
        targetChainId: chainId,
        switchChain,
        signMessageAsync,
      });
      if (!prep.ok) {
        throw new Error(passportEditWritePrepRefusalMessage(prep));
      }

      const newFiles = photos
        .filter((item): item is Extract<EditPhotoItem, { kind: "new" }> => item.kind === "new")
        .map((item) => item.file);
      const createdAt = baselineMetadata.createdAt ?? new Date().toISOString();

      const savedMetadataRef: { current: PassportMetadata | null } = {
        current: null,
      };

      const uri = await uploadPassportToStorage({
        newPhotoFiles: newFiles,
        buildMetadata: (uploadedNewPhotoUris) => {
          let uploadIndex = 0;
          const photoUris = photos.map((item) => {
            if (item.kind === "existing") return item.uri;
            return uploadedNewPhotoUris[uploadIndex++]!;
          });
          const wire = buildMetadataWireForEdit(form, photoUris, { createdAt });
          savedMetadataRef.current = parseMetadataJson(wire);
          return wire;
        },
        account,
        evmSignMessage,
        svmWallet,
        depositPorts,
        onProgress: setUploadProgress,
      });

      const savedMetadata = savedMetadataRef.current;
      if (!savedMetadata) {
        throw new Error("Failed to prepare saved metadata.");
      }

      setUploadProgress(null);
      setPhase("saving");
      const result = await runTx(() =>
        setPassportUri({ chainId, tokenId, uri }),
      );
      if (!result.ok) {
        setUploadProgress(null);
        setPhase("idle");
        resetWrite();
        return;
      }

      setBaselineMetadata(savedMetadata);
      setForm(metadataToFormInput(savedMetadata));
      setPhotos(initialEditPhotos(savedMetadata.photos));
      setPassportStatus((prev) =>
        hadVerificationResetOnSave ? "UNVERIFIED" : prev,
      );
      setHadVerificationReset(hadVerificationResetOnSave);
      setShowSuccess(true);
      setPhase("success");
      resetWrite();
    } catch (err) {
      setFormError(formatPassportUploadError(err));
      setUploadProgress(null);
      setPhase("idle");
      resetWrite();
    }
  };

  const onSubmit = () => {
    const nextErrors = validateCreateFormInput(form);
    if (photos.length < 1) {
      setErrors({ ...nextErrors, photos: "At least one photo is required." });
      return;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const previewPhotoUris = photos.map((item) =>
      item.kind === "existing" ? item.uri : `new:${item.id}`,
    );
    const afterMetadata = formInputToMetadataPreview(form, previewPhotoUris, {
      createdAt: baselineMetadata.createdAt,
      updatedAt: new Date().toISOString(),
    });

    const diff = diffPassportMetadata(baselineMetadata, afterMetadata);
    if (hasAnchorChanges(diff) || diff.cosmetic.length > 0) {
      setPendingDisplay(
        formatMetadataDiffForDisplay(diff, { photoContext: photoDisplayContext }),
      );
      setConfirmOpen(true);
      return;
    }
    void executeSave();
  };

  const isBusy =
    phase === "uploading" ||
    phase === "saving" ||
    phase === "confirming" ||
    txPhase !== "idle" ||
    isPending ||
    isOptimizingPhotos;

  const displayPhase =
    txPhase === "confirming" || txPhase === "indexing"
      ? "confirming"
      : phase;
  const saveButtonLabel =
    displayPhase === "idle" || displayPhase === "success"
      ? "Save changes"
      : editPhaseLabel(displayPhase);

  if (!writeAvail.available) {
    return (
      <TxWriteRefusal
        refusal={writeAvail}
        disconnectedTitle="Connect wallet to edit this passport."
        className="space-y-4"
      />
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-8 px-4 py-10">
      <div className="flex items-center justify-between gap-4">
        <h1 className="flex flex-wrap items-baseline gap-x-2 text-xl font-medium">
          <span>Edit passport</span>
          <PassportIdLabel tokenId={tokenId} chainId={chainId} prefix="none" />
        </h1>
        <Button variant="ghost" size="sm" asChild>
          <Link href={`/marketplace/${tokenId}?chain=${chainId}`}>← Back</Link>
        </Button>
      </div>

      {showSuccess && (
        <PassportEditSuccessBanner
          tokenId={tokenId}
          chainId={chainId}
          hadVerificationReset={hadVerificationReset}
          onDismiss={() => {
            setShowSuccess(false);
            setPhase("idle");
          }}
        />
      )}

      <PassportIndexerSyncBanner
        tokenId={tokenId}
        chainId={chainId}
        enabled={showSuccess}
        variant="edit"
      />

      {passportStatus === "VERIFIED" && (
        <p className="rounded-md border border-status-error/40 p-4 text-sm text-text-secondary">
          {VERIFIED_ANCHOR_WARNING}
        </p>
      )}

      {switchPrompt.show && (
        <p className="rounded-md border border-border-hover bg-bg-surface p-4 text-sm text-text-secondary">
          {(() => {
            const named = commercialNetworkLabel(chainId);
            return named.ok
              ? `Switch to ${named.label} to save. `
              : "Switch to a configured Kargain network to save. ";
          })()}
          <button
            type="button"
            className="link-underline"
            onClick={() => {
              if (!switchPrompt.switchAvail.available) return;
              if (eip155 != null) void switchChain(eip155);
            }}
          >
            Switch network
          </button>
        </p>
      )}

      {(formError ?? txError) && (
        <p className="font-sans text-sm whitespace-pre-line text-status-error" role="alert">
          {formError ?? txError}
        </p>
      )}
      {syncLagged && (
        <p role="status" className="font-sans text-xs text-text-tertiary">
          {TX_SYNC_LAG_ADVISORY}
        </p>
      )}

      <div className="space-y-4 rounded-md border border-border-default bg-bg-surface p-6">
        <PassportMetadataFields
          form={form}
          errors={errors}
          disabled={isBusy}
          onFieldChange={updateField}
        />

        <div className="space-y-4 border-t border-border-default pt-6">
          <div>
            <p className="font-sans text-sm font-medium text-text-primary">Photos</p>
            <p className="mt-1 font-sans text-xs text-text-secondary">
              First photo is the cover.
            </p>
          </div>
          <PassportUploadPreflightBanner
            accountKind={accountKind}
            photos={newPhotosForPreflight}
            isLoadingKind={isLoadingAccountKind}
            context="edit"
          />
          {photos.length > 0 && (
            <div className="space-y-2">
              <p className="font-mono text-xs text-text-tertiary">
                Use arrows to reorder.
              </p>
              <PhotoThumbGrid
                items={photos.map((item, index) =>
                  item.kind === "existing"
                    ? {
                        id: item.id,
                        kind: "remote" as const,
                        reference: parseMediaReference(item.uri, chainId),
                        alt: "Existing photo",
                      }
                    : {
                        id: item.id,
                        kind: "blob" as const,
                        src: blobPreviewSrcs[index]!,
                        alt: item.file.name,
                      },
                )}
                disabled={isBusy}
                onRemove={removePhoto}
                onReorder={reorderPhoto}
              />
            </div>
          )}
          {photos.length < MAX_PHOTOS && (
            <PhotoDropZone
              onFiles={onPhotosSelected}
              maxPhotos={MAX_PHOTOS}
              disabled={isBusy}
              isOptimizing={isOptimizingPhotos}
              inputId="passport-edit-photos"
            />
          )}
          {photos.length >= MAX_PHOTOS && (
            <p className="font-mono text-xs text-text-secondary">
              {MAX_PHOTOS}/{MAX_PHOTOS} photos added
            </p>
          )}
          {errors.photos && <p className="text-xs text-status-error">{errors.photos}</p>}
        </div>

        {phase === "uploading" &&
          (uploadProgress ? (
            <PassportUploadProgressPanel uploadProgress={uploadProgress} context="edit" />
          ) : (
            <p className="font-sans text-sm text-text-secondary">{editUploadStarting()}</p>
          ))}

        {displayPhase === "saving" && (
          <p className="font-sans text-sm text-text-secondary">{editSavingOnChain()}</p>
        )}

        {displayPhase === "confirming" && (
          <p className="font-sans text-sm text-text-secondary">
            {(() => {
              const named = commercialNetworkLabel(chainId);
              return named.ok
                ? editConfirmingOnChain(named.label)
                : editConfirming();
            })()}
          </p>
        )}

        <Button type="button" className="w-full" disabled={isBusy} onClick={onSubmit}>
          {saveButtonLabel}
        </Button>
      </div>

      <MetadataChangeConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        display={pendingDisplay}
        status={passportStatus}
        onConfirm={() => {
          setConfirmOpen(false);
          void executeSave();
        }}
      />
      <StorageDepositDisclosureDialog {...depositDisclosure} />
    </div>
  );
}
