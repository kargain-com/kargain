import Link from "next/link";

import { ContentImage } from "@/components/media/content-image";
import { PassportIdLabel } from "@/components/passport/passport-id-label";
import { PassportStatusBadge } from "@/components/ui/passport-status-badge";
import {
  LISTING_CARD_IMAGE_SIZES_NARROW,
  isListingCardFirstViewport,
} from "@/lib/marketplace/listing-card-grid";
import {
  LISTING_CARD_IMAGE_FRAME,
  LISTING_CARD_IMAGE_PLACEHOLDER,
} from "@/lib/marketplace/listing-card-media";
import { isProfilePassportBridgedAway } from "@/lib/passport/map-profile-passport";
import { resolvePassportPresence } from "@/lib/passport/action-surface";
import {
  derivePassportTrustDisplay,
  passportAwayActionCopy,
  type PassportPresence,
} from "@/lib/passport/presence";
import { buildProfilePassportTitle } from "@/lib/passport/vehicle-label";
import type { MediaReference } from "@/lib/storage/media-reference";
import type { PassportStatus } from "@/lib/types/ponder";
import { cn } from "@/lib/utils";
import { commercialNetworkLabel } from "@/lib/web3/chain-selector-state";

export type ProfilePassportCardProps = {
  tokenId: string;
  status: PassportStatus;
  /** Origin chain for id label — null when origin is absent (named, never invent 0). */
  chainId: number | null;
  /** Custody chain for detail link + bridged-away badge; null when unresolved. */
  custodyChain: number | null;
  custodyUnresolved?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  vin?: string | null;
  image?: MediaReference | null;
  /** Own-profile bridge transit overlay. */
  transitBadge?: string | null;
  hrefChainId?: number;
  /** Index in the profile grid — first-viewport covers get `priority`. */
  index?: number;
};

/** Reserved two-line title block — keeps tile height stable across labels. */
const TITLE_SLOT =
  "line-clamp-2 min-h-[2.5rem] text-sm font-medium leading-snug text-text-primary";

/** Fixed mono meta lines under the title (state + VIN). */
const META_SLOT = "h-4 truncate font-mono text-xs tabular-nums text-text-tertiary";

const ORIGIN_ABSENT_PRESENCE: PassportPresence = { status: "location_pending" };

export function ProfilePassportCard({
  tokenId,
  status,
  chainId,
  custodyChain,
  custodyUnresolved,
  make,
  model,
  year,
  vin,
  image,
  transitBadge,
  hrefChainId,
  index,
}: ProfilePassportCardProps) {
  const priority =
    index !== undefined ? isListingCardFirstViewport(index) : false;
  const bridgedAway =
    chainId != null &&
    custodyChain != null &&
    !transitBadge &&
    isProfilePassportBridgedAway(chainId, custodyChain);
  // Inventory presence from indexer location — not escrow custody.
  // Lock omitted when fold/unresolved custody — honest “not read”, never false.
  // No origin and no custody → named unread (never invent viewChainId 0).
  const viewChainId = chainId ?? custodyChain;
  const presence: PassportPresence =
    viewChainId == null
      ? ORIGIN_ABSENT_PRESENCE
      : resolvePassportPresence({
          viewChainId,
          custodyLock:
            custodyUnresolved || custodyChain == null
              ? { status: "pending" }
              : {
                  status: "known",
                  locked: bridgedAway || Boolean(transitBadge),
                },
          ponderCustodyChain: custodyChain,
          custodyUnresolved: custodyUnresolved ?? null,
          locationChainId: custodyChain,
        });
  const trustDisplay = derivePassportTrustDisplay(presence, status);
  const linkChain = hrefChainId ?? custodyChain ?? chainId;
  const title = buildProfilePassportTitle({
    year,
    make,
    model,
    tokenId,
    chainId: chainId ?? undefined,
  });
  const stateText = transitBadge
    ? transitBadge
    : presence.status === "location_pending" ||
        presence.status === "location_refused" ||
        presence.status === "location_unresolved"
      ? passportAwayActionCopy(presence)
      : bridgedAway && custodyChain != null
        ? (() => {
            const named = commercialNetworkLabel(custodyChain);
            return named.ok ? `on ${named.label}` : "on another network";
          })()
        : "";
  const vinText = vin?.trim() ?? "";

  const cardClass = cn(
    "group flex h-full flex-col overflow-hidden rounded-md border bg-bg-card transition-colors duration-150",
    "focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]",
    trustDisplay.showVerifiedAccent
      ? "border-accent-warm group-focus-visible:border-accent-warm"
      : "border-border-default hover:border-border-hover group-focus-visible:border-border-hover",
  );

  const body = (
    <>
      <div className={LISTING_CARD_IMAGE_FRAME}>
        {image ? (
          <ContentImage
            reference={image}
            alt={title}
            sizes={LISTING_CARD_IMAGE_SIZES_NARROW}
            priority={priority}
          />
        ) : (
          <div className={LISTING_CARD_IMAGE_PLACEHOLDER}>No image</div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-2 p-3">
        <h3 className={TITLE_SLOT}>{title}</h3>
        <div className="flex min-w-0 items-center gap-2">
          {trustDisplay.badgeStatus != null ? (
            <PassportStatusBadge
              status={trustDisplay.badgeStatus}
              className="shrink-0"
            />
          ) : null}
          <PassportIdLabel
            tokenId={tokenId}
            chainId={chainId ?? undefined}
            prefix="none"
            variant="mono"
            className="min-w-0 truncate text-text-secondary"
          />
        </div>
        <p className={META_SLOT} title={stateText || undefined}>
          {stateText || "\u00a0"}
        </p>
        <p className={META_SLOT} title={vinText || undefined}>
          {vinText || "\u00a0"}
        </p>
      </div>
    </>
  );

  if (linkChain == null) {
    return (
      <div className={cardClass} aria-label={`${title} — network unknown`}>
        {body}
      </div>
    );
  }

  return (
    <Link
      href={`/marketplace/${tokenId}?chain=${linkChain}`}
      className={cardClass}
    >
      {body}
    </Link>
  );
}
