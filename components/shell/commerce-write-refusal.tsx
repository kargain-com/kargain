"use client";

/**
 * Named cause for a refused commerce write.
 * Dimmed control stays visible only when the network does not support the
 * action. A missing or wrong wallet keeps the surface sentence and connect.
 * Sentences come from the admission owner.
 */

import { Button } from "@/components/ui/button";
import { CommerceAdmissionRefusalView } from "@/components/shell/commerce-admission-refusal";
import {
  commerceAdmissionCauseCopy,
  commerceAdmissionShowsDimmedControl,
  isCommerceAdmissionRefusal,
  type CommerceAdmission,
} from "@/lib/web3/commerce-admission";

type Props = {
  admission: CommerceAdmission;
  disconnectedTitle?: string;
  actionLabel?: string;
  className?: string;
};

export function CommerceWriteRefusal({
  admission,
  disconnectedTitle,
  actionLabel,
  className,
}: Props) {
  if (!isCommerceAdmissionRefusal(admission)) return null;
  if (actionLabel && commerceAdmissionShowsDimmedControl(admission)) {
    return (
      <div className={className ?? "space-y-3"}>
        <p className="font-sans text-sm text-text-secondary" role="status">
          {commerceAdmissionCauseCopy(admission)}
        </p>
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled
          aria-disabled="true"
        >
          {actionLabel}
        </Button>
      </div>
    );
  }
  return (
    <CommerceAdmissionRefusalView
      refusal={admission}
      disconnectedTitle={disconnectedTitle}
      className={className}
    />
  );
}
