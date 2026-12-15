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

type LinkPhase =
  | { kind: "pending" }
  | { kind: "href"; href: string }
  | { kind: "unavailable" };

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

  const [phase, setPhase] = useState<LinkPhase>({ kind: "pending" });

  useEffect(() => {
    let cancelled = false;
    setPhase({ kind: "pending" });

    const ref = referenceFromParts(kind, namespace, id, reason);
    if (ref.kind !== "arweave") {
      setPhase({ kind: "unavailable" });
      return;
    }

    void resolveMediaLinkAction(ref).then((href) => {
      if (cancelled) return;
      setPhase(href != null ? { kind: "href", href } : { kind: "unavailable" });
    });

    return () => {
      cancelled = true;
    };
  }, [kind, namespace, id, reason]);

  if (phase.kind === "unavailable") {
    return (
      <span className={cn("text-text-secondary", className)}>
        {MEDIA_UNAVAILABLE_COPY}
      </span>
    );
  }

  if (phase.kind === "pending") {
    return (
      <span className={cn("text-text-tertiary", className)} aria-busy="true">
        {children}
      </span>
    );
  }

  return (
    <a
      href={phase.href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      title={title}
    >
      {children}
    </a>
  );
}
