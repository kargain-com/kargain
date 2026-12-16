"use client";

import { useEffect, useState, type ReactNode } from "react";

import { resolveMediaLinkHref } from "@/lib/storage/media-link";
import {
  MEDIA_UNAVAILABLE_COPY,
  mediaReferenceKey,
  type MediaReference,
} from "@/lib/storage/media-reference";
import { cn } from "@/lib/utils";

export type MediaLinkProps = {
  reference: MediaReference;
  className?: string;
  title?: string;
  children: ReactNode;
};

type Resolved =
  | { key: string; href: string }
  | { key: string; href: null };

/**
 * Sole evidence / metadata-document link surface. Probes row gateways in the
 * browser via the media-link owner (parallel across instances); shows
 * unavailable text instead of a dead link.
 */
export function MediaLink({
  reference,
  className,
  title,
  children,
}: MediaLinkProps) {
  const key = mediaReferenceKey(reference);
  const namespace =
    reference.kind === "arweave" ? reference.namespace : null;
  const id = reference.kind === "arweave" ? reference.id : null;

  const [resolved, setResolved] = useState<Resolved | null>(null);
  const current =
    resolved != null && resolved.key === key ? resolved : null;

  useEffect(() => {
    if (namespace == null || id == null) return;

    let cancelled = false;
    void resolveMediaLinkHref({
      kind: "arweave",
      namespace,
      id,
    }).then((href) => {
      if (cancelled) return;
      setResolved({ key, href });
    });

    return () => {
      cancelled = true;
    };
  }, [key, namespace, id]);

  if (reference.kind !== "arweave") {
    return (
      <span className={cn("text-text-secondary", className)}>
        {MEDIA_UNAVAILABLE_COPY}
      </span>
    );
  }

  if (current == null) {
    return (
      <span className={cn("text-text-tertiary", className)} aria-busy="true">
        {children}
      </span>
    );
  }

  if (current.href == null) {
    return (
      <span className={cn("text-text-secondary", className)}>
        {MEDIA_UNAVAILABLE_COPY}
      </span>
    );
  }

  return (
    <a
      href={current.href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      title={title}
    >
      {children}
    </a>
  );
}
