"use client";

import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { StorageDepositDisclosureState } from "@/hooks/use-storage-deposit-ports";
import { storageDepositDisclosureView } from "@/lib/storage/storage-deposit-ports";

export type StorageDepositDisclosureDialogProps = StorageDepositDisclosureState;

function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <dt className="text-xs text-text-tertiary">{label}</dt>
      <dd className="text-sm text-text-primary">{children}</dd>
    </div>
  );
}

/**
 * In-app disclosure shown before any storage-deposit wallet prompt
 * (ADR 0017 Decision 10). Cancel or dismiss sends nothing.
 */
export function StorageDepositDisclosureDialog({
  open,
  disclosure,
  stack,
  onOpenChange,
  onConfirm,
  onCancel,
}: StorageDepositDisclosureDialogProps) {
  const view =
    disclosure != null && stack != null
      ? storageDepositDisclosureView(disclosure, stack)
      : null;

  return (
    <Dialog open={open && view != null} onOpenChange={onOpenChange}>
      <DialogContent showClose className="max-w-md">
        {view != null && (
          <>
            <DialogHeader>
              <DialogTitle>{view.title}</DialogTitle>
              <DialogDescription>
                Uploading needs storage credit. Review where the deposit goes
                before your wallet asks you to approve it.
              </DialogDescription>
            </DialogHeader>

            <dl className="space-y-4">
              <Field label="Amount leaving your wallet">
                <span className="font-mono tabular-nums">{view.amount}</span>
              </Field>
              <Field label="Recipient">
                <span>{view.recipientLabel}</span>
                <span
                  className="mt-1 block break-all font-mono text-xs text-text-secondary"
                  title={view.recipientAddress}
                >
                  {view.recipientAddress}
                </span>
              </Field>
              <Field label={view.holderLabel}>
                <span
                  className="block break-all font-mono text-xs text-text-secondary"
                  title={view.payerAddress}
                >
                  {view.payerAddress}
                </span>
              </Field>
            </dl>

            <ul className="space-y-2 text-sm text-text-secondary">
              <li>{view.holderNote}</li>
              <li className="rounded-md border border-status-error/30 p-3 text-text-primary">
                {view.refundNote}
              </li>
              <li>{view.leftoverNote}</li>
            </ul>

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
              <Button type="button" onClick={onConfirm}>
                Deposit and continue
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
