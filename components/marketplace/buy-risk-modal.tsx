"use client";

import Link from "next/link";
import { useState } from "react";

import { PassportIdLabel } from "@/components/passport/passport-id-label";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { sansLinkUnderline } from "@/lib/design/instrument-classes";
import type { PassportStatus } from "@/lib/types/ponder";
import type { VinCheck } from "@/lib/passport/vin-check";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  passportStatus: PassportStatus;
  vinCheck: VinCheck;
  hadDispute: boolean;
  tokenId: string;
  onConfirm: () => void;
  isPending: boolean;
  /** Amount captured when Buy now was pressed. */
  amountLabel?: string;
};

export function BuyRiskModal({
  open,
  onOpenChange,
  passportStatus,
  vinCheck,
  hadDispute,
  tokenId,
  onConfirm,
  isPending,
  amountLabel,
}: Props) {
  const [accepted, setAccepted] = useState(false);

  const handleOpenChange = (next: boolean) => {
    if (!next) setAccepted(false);
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showClose className="max-w-md">
        <DialogHeader>
          <DialogTitle>Review purchase risks</DialogTitle>
          <DialogDescription>
            This passport has trust signals you should review before buying. You will inherit its
            on-chain status as the new owner.
          </DialogDescription>
        </DialogHeader>

        {amountLabel != null ? (
          <p className="font-mono text-sm tabular-nums text-text-primary">
            You pay {amountLabel}
          </p>
        ) : null}

        <ul className="space-y-2 text-sm text-text-secondary">
          {passportStatus === "UNVERIFIED" && (
            <li className="rounded-md border border-status-error/30 p-4 text-text-primary">
              Passport is unverified — no independent inspection has confirmed the metadata.
            </li>
          )}
          {passportStatus === "DISPUTED" && (
            <li className="rounded-md border border-status-error/30 p-4 text-text-primary">
              Passport is disputed — review discrepancy records before proceeding.{" "}
              <Link
                href="#passport-records"
                className={sansLinkUnderline}
                onClick={() => onOpenChange(false)}
              >
                View dispute timeline
              </Link>
            </li>
          )}
          {vinCheck === "duplicate" && (
            <li className="rounded-md border border-status-error/30 p-4 text-text-primary">
              Duplicate VIN — another passport shares this VIN in the index.
            </li>
          )}
          {vinCheck === "unknown" && (
            <li className="rounded-md border border-status-error/30 p-4 text-text-primary">
              VIN not checked — this passport has no stored document or no VIN in it, so a
              duplicate cannot be ruled out.
            </li>
          )}
          {hadDispute && passportStatus === "UNVERIFIED" && (
            <li className="rounded-md border border-border-default p-4 text-text-secondary">
              This passport had a prior dispute. Metadata may have changed since resolution.
            </li>
          )}
        </ul>

        <div className="flex items-start gap-3">
          <Checkbox
            id="buy-risk-accept"
            checked={accepted}
            onCheckedChange={(v) => setAccepted(v === true)}
          />
          <Label htmlFor="buy-risk-accept" className="text-sm leading-snug text-text-primary">
            I accept the risk and want to proceed with purchase
          </Label>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!accepted || isPending}
            onClick={() => {
              onConfirm();
              setAccepted(false);
            }}
          >
            Buy anyway
          </Button>
        </div>

        <PassportIdLabel tokenId={tokenId} prefix="none" variant="mono" className="text-text-tertiary" />
      </DialogContent>
    </Dialog>
  );
}
