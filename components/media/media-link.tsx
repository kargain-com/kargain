"use client";

import { useEffect, useState, type ReactNode } from "react";

import { resolveMediaLinkAction } from "@/app/actions/media-link";
import {
  MEDIA_UNAVAILABLE_COPY,
  type MediaAbsenceReason,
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
 * Sole evidence / metadata-document link surface. Probes row gateways via
 * the media-link owner; shows unavailable text instead of a dead link.
 */
export function MediaLink({
  reference,
  className,
  title,
  children,
}: MediaLinkProps) {
  const kind = reference.kind;
  const namespace = reference.kind === "arweave" ? reference.namespace : 0;
  const id = reference.kind === "arweave" ? reference.id : "";
  const reason: MediaAbsenceReason =
    reference.kind === "absent" ? reference.reason : "empty";
  const key = `${kind}:${namespace}:${id}:${reason}`;

  const [resolved, setResolved] = useState<Resolved | null>(null);
  const current =
    resolved != null && resolved.key === key ? resolved : null;

  useEffect(() => {
    if (kind !== "arweave") return;

    let cancelled = false;
    const ref = referenceFromParts(kind, namespace, id, reason);
    void resolveMediaLinkAction(ref).then((href) => {
      if (cancelled) return;
      setResolved({ key, href });
    });

    return () => {
      cancelled = true;
    };
  }, [kind, namespace, id, reason, key]);

  if (kind !== "arweave") {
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
