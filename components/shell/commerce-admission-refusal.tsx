"use client";

/**
 * Chrome for {@link CommerceAdmissionRefusal}.
 * Mode absence uses {@link commerceModeAbsentCopy}; admission refusals
 * reuse {@link SurfaceAdmissionRefusalView}. Screens never derive sentences.
 */

import { EmptyState } from "@/components/ui/empty-state";
import { SurfaceAdmissionRefusalView } from "@/components/shell/surface-admission-refusal";
import {
  commerceAdmissionRefusalCopy,
  type CommerceAdmissionRefusal,
} from "@/lib/web3/commerce-admission";

type Props = {
  refusal: CommerceAdmissionRefusal;
  disconnectedTitle?: string;
  className?: string;
};

export function CommerceAdmissionRefusalView({
  refusal,
  disconnectedTitle,
  className,
}: Props) {
  if (refusal.status === "admission_refused") {
    return (
      <SurfaceAdmissionRefusalView
        refusal={refusal.refusal}
        disconnectedTitle={disconnectedTitle}
        className={className}
      />
    );
  }
  const copy = commerceAdmissionRefusalCopy(refusal);
  return (
    <div className={className ?? "space-y-3"}>
      <EmptyState
        variant="infrastructure"
        level="B"
        title={copy.title}
        description={copy.description}
      />
    </div>
  );
}
