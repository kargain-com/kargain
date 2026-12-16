"use client";

import Image from "next/image";
import { useState } from "react";

import {
  contentImageAfterError,
  contentImagePhaseAt,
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
  const [gatewayIndex, setGatewayIndex] = useState(0);
  const [activeKey, setActiveKey] = useState(key);

  // Adjust state during render when the reference identity changes so the
  // previous reference's URL never paints (React docs: adjust state while rendering).
  if (activeKey !== key) {
    setActiveKey(key);
    setGatewayIndex(0);
  }

  const index = activeKey === key ? gatewayIndex : 0;
  const phase = contentImagePhaseAt(reference, index);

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
      onError={() => {
        const next = contentImageAfterError(phase);
        if (next.kind === "loading") {
          setGatewayIndex(next.index);
          return;
        }
        // Past the last gateway → contentImagePhaseAt yields unavailable.
        setGatewayIndex(phase.urls.length);
      }}
      className={cn(
        fit === "cover" ? "object-cover" : "object-contain",
        className,
      )}
    />
  );
}
