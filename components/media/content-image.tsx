"use client";

import Image from "next/image";
import { useState } from "react";

import {
  contentImageAfterError,
  contentImagePhaseAt,
  type ContentImagePhase,
} from "@/lib/storage/content-image-state";
import {
  MEDIA_UNAVAILABLE_COPY,
  mediaReferenceKey,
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
  const key = mediaReferenceKey(reference);
  const [phase, setPhase] = useState<ContentImagePhase>(() =>
    contentImagePhaseAt(reference),
  );
  const [activeKey, setActiveKey] = useState(key);

  // Adjust state during render when the reference identity changes so the
  // previous reference's URL never paints (React docs: adjust state while rendering).
  if (activeKey !== key) {
    setActiveKey(key);
    setPhase(contentImagePhaseAt(reference));
  }

  const current = activeKey === key ? phase : contentImagePhaseAt(reference);

  if (current.kind === "absent" || current.kind === "unavailable") {
    return <UnavailablePlate className={className} />;
  }

  return (
    <Image
      src={current.url}
      alt={alt}
      fill
      sizes={sizes}
      priority={priority}
      onError={() => {
        setPhase(contentImageAfterError(current));
      }}
      className={cn(
        fit === "cover" ? "object-cover" : "object-contain",
        className,
      )}
    />
  );
}
