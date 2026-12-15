"use client";

import Image from "next/image";
import { useEffect, useState } from "react";

import {
  contentImageAfterError,
  contentImageInitialPhase,
  type ContentImagePhase,
} from "@/lib/storage/content-image-state";
import {
  MEDIA_UNAVAILABLE_COPY,
  type MediaAbsenceReason,
  type MediaReference,
} from "@/lib/storage/media-reference";
import { cn } from "@/lib/utils";

export type ContentImageProps = {
  reference: MediaReference;
  alt: string;
  /** Responsive `sizes` for the optimizer — required. */
  sizes: string;
  /** First-viewport / LCP: eager + high fetch priority. */
  priority?: boolean;
  /** Cover (cards/hero) or contain (lightbox). */
  fit?: "cover" | "contain";
  className?: string;
};

function UnavailablePlate({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "absolute inset-0 flex items-center justify-center bg-bg-surface text-xs text-text-secondary",
        className,
      )}
      role="img"
      aria-label={MEDIA_UNAVAILABLE_COPY}
    >
      {MEDIA_UNAVAILABLE_COPY}
    </div>
  );
}

function referenceFromParts(
  kind: MediaReference["kind"],
  namespace: number,
  id: string,
  reason: MediaAbsenceReason,
): MediaReference {
  if (kind === "arweave") return { kind: "arweave", namespace, id };
  return { kind: "absent", reason };
}

/**
 * Sole renderer for content-addressed passport/listing photos.
 * Tries the record's row gateways in order; shows a neutral unavailable
 * state when every gateway fails or the reference is an absence.
 * Parent must be `position: relative` with a definite size (`fill`).
 */
export function ContentImage({
  reference,
  alt,
  sizes,
  priority = false,
  fit = "cover",
  className,
}: ContentImageProps) {
  const kind = reference.kind;
  const namespace = reference.kind === "arweave" ? reference.namespace : 0;
  const id = reference.kind === "arweave" ? reference.id : "";
  const reason: MediaAbsenceReason =
    reference.kind === "absent" ? reference.reason : "empty";

  const [phase, setPhase] = useState<ContentImagePhase>(() =>
    contentImageInitialPhase(reference),
  );

  useEffect(() => {
    setPhase(
      contentImageInitialPhase(
        referenceFromParts(kind, namespace, id, reason),
      ),
    );
  }, [kind, namespace, id, reason]);

  if (phase.kind === "absent" || phase.kind === "unavailable") {
    return <UnavailablePlate className={className} />;
  }

  return (
    <Image
      src={phase.url}
      alt={alt}
      fill
      sizes={sizes}
      priority={priority}
      onError={() => setPhase((current) => contentImageAfterError(current))}
      className={cn(
        fit === "cover" ? "object-cover" : "object-contain",
        className,
      )}
    />
  );
}
