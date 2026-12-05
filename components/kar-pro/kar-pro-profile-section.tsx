"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import {
  KarProProfileFields,
  type KarProProfileFieldValues,
} from "@/components/kar-pro/kar-pro-profile-fields";
import { Button } from "@/components/ui/button";
import { useActiveAccount } from "@/hooks/use-active-account";
import { StorageDepositDisclosureDialog } from "@/components/storage/storage-deposit-disclosure-dialog";
import { useStorageDepositPorts } from "@/hooks/use-storage-deposit-ports";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { KarProPassAbi } from "@/lib/contracts/abis.generated";
import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import { proShowroomHref } from "@/lib/kar-pro/pro-showroom-href";
import { uploadKarProMetadata } from "@/lib/kar-pro/upload-kar-pro-metadata";
import { arUriToHttp } from "@/lib/storage/ar-gateway";
import { resolveEvmChain } from "@/lib/web3/commercial-active";
import { karProPassAddress } from "@/lib/web3/deployment-addresses";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

type KarProProfileSectionProps = {
  chainId: number;
  category: number;
  name: string;
  slug?: string;
  metadataURI?: string;
  address: `0x${string}`;
  onUpdated?: () => void;
};

async function fetchMetadataFields(
  metadataURI: string | undefined,
  namespace: number,
): Promise<Pick<KarProProfileFieldValues, "slug" | "description" | "website" | "location">> {
  if (!metadataURI?.startsWith("ar://")) {
    return { slug: "", description: "", website: "", location: null };
  }
  try {
    const url = arUriToHttp(metadataURI, namespace);
    if (!url) return { slug: "", description: "", website: "", location: null };
    const res = await fetch(url);
    if (!res.ok) return { slug: "", description: "", website: "", location: null };
    const text = await res.text();
    const parsed = parseKarProMetadataJson(text);
    return {
      slug: parsed?.slug ?? "",
      description: parsed?.description ?? "",
      website: parsed?.website ?? "",
      location: parsed?.location ?? null,
    };
  } catch {
    return { slug: "", description: "", website: "", location: null };
  }
}

export function KarProProfileSection({
  chainId,
  category,
  name,
  slug: slugProp,
  metadataURI,
  address,
  onUpdated,
}: KarProProfileSectionProps) {
  const { account, svmWallet } = useActiveAccount();
  const { ports: depositPorts, disclosure: depositDisclosure } =
    useStorageDepositPorts(svmWallet);
  const { evmSignMessage } = depositPorts;
  const { writeContractAsync } = useEvmWriteContract();
  const { runTx, phase: txPhase, error: txSyncError, syncLagged } = useTxSync(chainId);
  const wagmiChain = evmWagmiChain(chainId);
  const wc = wagmiChain.ok ? wagmiChain.chainId : undefined;

  const [editing, setEditing] = useState(false);
  const [fields, setFields] = useState<KarProProfileFieldValues>({
    categoryIndex: category,
    name,
    slug: slugProp ?? "",
    description: "",
    website: "",
    location: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resolvedEip155 = resolveEvmChain(chainId);
  const eip155 = resolvedEip155.ok ? resolvedEip155.chainId : undefined;
  const proPass = eip155 != null ? karProPassAddress(eip155) : undefined;
  const showroomSlug = (slugProp ?? "").trim() || fields.slug.trim();
  const isBusy = loading || txPhase !== "idle";

  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    void (async () => {
      const extra = await fetchMetadataFields(metadataURI, chainId);
      if (!cancelled) {
        setFields({
          categoryIndex: category,
          name,
          slug: extra.slug || slugProp || "",
          description: extra.description,
          website: extra.website,
          location: extra.location,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, category, name, metadataURI, slugProp, chainId]);

  const onSaveProfile = async () => {
    if (!proPass || !fields.name.trim() || !fields.slug.trim()) return;
    setError(null);
    setLoading(true);

    try {
      const metadataUri = await uploadKarProMetadata(
        {
          categoryIndex: fields.categoryIndex,
          name: fields.name.trim(),
          slug: fields.slug.trim(),
          description: fields.description.trim() || undefined,
          website: fields.website.trim() || undefined,
          location: fields.location,
        },
        {
          account,
          evmSignMessage,
          svmWallet,
          depositPorts,
        },
      );

      setLoading(false);
      const result = await runTx(
        () =>
          writeContractAsync({
            address: proPass,
            abi: KarProPassAbi,
            functionName: "updateProfile",
            args: [fields.categoryIndex, fields.name.trim(), metadataUri],
            chainId: wc,
          }),
        {
          mapError: txErrorMessage,
        },
      );
      if (result.ok) {
        setEditing(false);
        onUpdated?.();
      }
    } catch (err) {
      setError(txErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-md border border-border-default bg-bg-card p-6 md:p-8">
      {editing ? (
        <div className="space-y-5">
          <KarProProfileFields
            idPrefix="kar-pro-edit"
            values={fields}
            onChange={setFields}
            disabled={isBusy}
            ownerAddress={address}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={isBusy || !fields.name.trim() || !fields.slug.trim()}
              onClick={() => void onSaveProfile()}
            >
              {txPhase === "indexing" ? "Confirming…" : isBusy ? "Saving…" : "Save profile"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={isBusy}
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" disabled={isBusy} onClick={() => setEditing(true)}>
            Update profile
          </Button>
          {showroomSlug && (
            <Button type="button" variant="ghost" asChild>
              <Link href={proShowroomHref(showroomSlug, chainId)}>View showroom →</Link>
            </Button>
          )}
        </div>
      )}

      {(error ?? txSyncError) && (
        <p role="alert" className="mt-4 font-sans text-fluid-sm text-status-error">
          {error ?? txSyncError}
        </p>
      )}
      {syncLagged && (
        <p role="status" className="font-sans text-xs text-text-tertiary">
          {TX_SYNC_LAG_ADVISORY}
        </p>
      )}
      <StorageDepositDisclosureDialog {...depositDisclosure} />
    </div>
  );
}
