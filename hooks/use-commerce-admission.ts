"use client";

/**
 * React port for {@link admitCommerce}. Components consume the packed
 * result — they do not compare VM or family.
 */

import { useMemo } from "react";

import { useActiveAccount } from "@/hooks/use-active-account";
import {
  admitCommerce,
  type CommerceAdmission,
  type CommerceCapability,
} from "@/lib/web3/commerce-admission";
import type { CommercialRegistry } from "@/lib/web3/commercial-active";

export function useCommerceAdmission(
  capability: CommerceCapability,
  namespace: number | null | undefined,
  registry?: CommercialRegistry,
): CommerceAdmission {
  const { account } = useActiveAccount();
  return useMemo(
    () => admitCommerce(account, capability, namespace, registry),
    [account, capability, namespace, registry],
  );
}
