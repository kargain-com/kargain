"use client";

import { useActiveAccount, requireEvmSession } from "@/hooks/use-active-account";

import { CommentIcon } from "@/components/ui/icons";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { WalletLoginButton } from "@/components/wallet-login-button";
import { useMessagingSession } from "@/hooks/use-messaging-session";
import { useNostrProfile } from "@/hooks/use-nostr-profile";
import { usePeerMessagingReachability } from "@/hooks/use-peer-messaging-reachability";
import {
  buildListingInquiryDraft,
  setComposeDraft,
} from "@/lib/messaging/compose-draft";
import { ContactPeerError, contactPeer } from "@/lib/messaging/contact-peer";
import {
  awaitActiveSnapshot,
  isSvmMessagingRefusal,
  needsMessagingSetupCard,
  SVM_MESSAGING_UNAVAILABLE,
} from "@/lib/messaging/snapshot-ui";
import { evmSessionRefusalCopy } from "@/hooks/use-active-account";
import { isMessageablePeerOnCommercialChains } from "@/lib/web3/wallet-account";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";

type Props = {
  peerAddress: string;
  label: string;
  listingTokenId?: string | null;
};

export function SellerContactButton({ peerAddress, label, listingTokenId }: Props) {
  const { account, signingBinding } = useActiveAccount();
  const evm = requireEvmSession(account);
  const address = evm.ok ? evm.address : undefined;
  const connector = signingBinding.ok ? signingBinding.connector : undefined;
  const router = useRouter();
  const { snapshot, dispatch, session } = useMessagingSession();
  const needsMessagingSetup = needsMessagingSetupCard(snapshot);
  const evmPeer = isEvmHexAddress(peerAddress) ? peerAddress : undefined;
  const { profile: peerProfile } = useNostrProfile(evmPeer);
  const { reachable, message, isLoading } = usePeerMessagingReachability(evmPeer);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (
    address &&
    evmPeer &&
    address.toLowerCase() === evmPeer.toLowerCase()
  ) {
    return null;
  }

  if (!evm.ok) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-text-secondary" role="status">
          {isSvmMessagingRefusal(evm.cause)
            ? SVM_MESSAGING_UNAVAILABLE
            : evmSessionRefusalCopy(evm.cause)}
        </p>
        <WalletLoginButton />
      </div>
    );
  }

  if (evmPeer == null) {
    return (
      <p className="text-sm text-text-secondary" role="status">
        {SVM_MESSAGING_UNAVAILABLE}
      </p>
    );
  }

  if (!isMessageablePeerOnCommercialChains(evmPeer)) {
    return (
      <p className="text-sm text-text-secondary" role="status">
        This seller cannot receive messages.
      </p>
    );
  }

  if (!isLoading && !reachable && message) {
    return (
      <p className="text-sm text-text-secondary" role="status">
        {message}
      </p>
    );
  }

  const handleClick = async () => {
    setActionError(null);
    setBusy(true);
    session?.requestLocalClient();
    try {
      if (needsMessagingSetup) {
        dispatch({ type: "enable" });
      }

      if (!session) return;
      await awaitActiveSnapshot(session);

      const activeClient = session.getXmtpClient();
      if (!activeClient) return;

      const provider = await connector?.getProvider?.();
      const conversation = await contactPeer({
        client: activeClient,
        ensureReady: async () => session.getXmtpClient(),
        peerAddress: evmPeer,
        nostrProfile: peerProfile,
        provider,
      });
      if (listingTokenId) {
        setComposeDraft(conversation.id, buildListingInquiryDraft(listingTokenId));
      }
      router.push(`/messages/${conversation.id}`);
    } catch (e) {
      setActionError(
        e instanceof ContactPeerError
          ? e.message
          : e instanceof Error
            ? e.message
            : "Could not open conversation.",
      );
    } finally {
      session?.releaseLocalClient();
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="gap-2"
        disabled={busy || isLoading}
        onClick={() => void handleClick()}
        aria-label={label}
      >
        <CommentIcon size={16} className="h-4 w-4" aria-hidden />
        {busy ? "Opening…" : label}
      </Button>
      {actionError && (
        <p className="text-sm text-status-error" role="alert">
          {actionError}
        </p>
      )}
    </div>
  );
}
