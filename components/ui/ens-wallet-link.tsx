"use client";

import Link from "next/link";
import { getAddress, type Address } from "viem";

import { useEnsProfile } from "@/hooks/use-ens-profile";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
import { monoLink } from "@/lib/design/instrument-classes";
import { shortAddress } from "@/lib/web3/wallet-display";
import { cn } from "@/lib/utils";

function checksumAddress(address: string): string {
  try {
    return getAddress(address as Address);
  } catch {
    return address;
  }
}

type Props = {
  address: string;
  href?: string;
  externalHref?: string;
  className?: string;
};

export function EnsWalletLink({ address, href, externalHref, className }: Props) {
  const evm = isEvmHexAddress(address);
  const full = evm ? checksumAddress(address) : address;
  const { displayName, isLoading } = useEnsProfile(
    evm ? (full as Address) : undefined,
  );
  const short = shortAddress(full);
  const hasEnsName =
    evm && displayName.length > 0 && displayName !== short && !displayName.startsWith("0x");
  const linkClassName = cn(monoLink, className);

  if (evm && isLoading) {
    return <span className="inline-block h-4 w-24 animate-pulse rounded-sm bg-bg-surface" />;
  }

  const primary = hasEnsName ? displayName : short;
  const label = (
    <span className="inline-flex flex-col gap-0.5">
      {externalHref ? (
        <a
          href={externalHref}
          target="_blank"
          rel="noopener noreferrer"
          title={full}
          className={linkClassName}
        >
          {primary}
        </a>
      ) : (
        <Link href={href ?? `/profile/${full}`} title={full} className={linkClassName}>
          {primary}
        </Link>
      )}
      {hasEnsName && (
        <span className="font-mono text-xs text-text-secondary">{short}</span>
      )}
    </span>
  );

  return label;
}
