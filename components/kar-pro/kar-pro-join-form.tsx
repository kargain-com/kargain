"use client";

import { useState } from "react";

import {
  KarProProfileFields,
  type KarProProfileFieldValues,
  type SlugAvailabilityStatus,
} from "@/components/kar-pro/kar-pro-profile-fields";
import { Button } from "@/components/ui/button";
import { SurfaceAdmissionRefusalView } from "@/components/shell/surface-admission-refusal";
import { useActiveAccount } from "@/hooks/use-active-account";
import { useMinStakeNative } from "@/hooks/use-min-stake-native";
import { StorageDepositDisclosureDialog } from "@/components/storage/storage-deposit-disclosure-dialog";
import { useStorageDepositPorts } from "@/hooks/use-storage-deposit-ports";
import { TX_SYNC_LAG_ADVISORY, useTxSync } from "@/hooks/use-tx-sync";
import { KarProStakingAbi } from "@/lib/contracts/abis.generated";
import { categoryIndexToLabel } from "@/lib/kar-pro/kar-pro-metadata";
import {
  KAR_PRO_PER_NETWORK_JOIN_DISCLOSURE,
  karProAlreadyActiveElsewhere,
  karProAlreadyActiveElsewhereCopy,
} from "@/lib/kar-pro/membership-roster";
import { SLUG_PATTERN } from "@/lib/kar-pro/kar-pro-slug-rules";
import { uploadKarProMetadata } from "@/lib/kar-pro/upload-kar-pro-metadata";
import { resolveEvmChain } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import {
  admitSurface,
  admitSurfaceEvmAddress,
  isSurfaceAdmissionAvailable,
} from "@/lib/web3/surface-admission";
import { karProStakingAddress } from "@/lib/web3/deployment-addresses";
import {
  commercialNetworkLabel,
  commercialNetworkLabelCauseCopy,
} from "@/lib/web3/chain-selector-state";
import { txErrorMessage } from "@/lib/marketplace/tx-error-message";
import { useEvmWriteContract } from "@/lib/web3/evm-write-adapter";

type LoadingPhase = "idle" | "uploading";

function JoinNetworkContext({
  chainId,
  otherActiveChainIds,
}: {
  chainId: number;
  otherActiveChainIds: readonly number[];
}) {
  const named = commercialNetworkLabel(chainId);
  const already = karProAlreadyActiveElsewhere(otherActiveChainIds);
  return (
    <div className="space-y-2">
      <p className="font-mono text-xs tabular-nums text-text-tertiary">
        {named.ok ? (
          <>
            Creating on {named.label}{" "}
            <span className="text-text-tertiary">({chainId})</span>
          </>
        ) : (
          commercialNetworkLabelCauseCopy(named.cause)
        )}
      </p>
      {already.kind === "elsewhere" ? (
        <p className="font-sans text-xs text-text-tertiary">
          {karProAlreadyActiveElsewhereCopy(already)}
        </p>
      ) : null}
      <p className="font-sans text-fluid-sm text-text-secondary">
        {KAR_PRO_PER_NETWORK_JOIN_DISCLOSURE}
      </p>
    </div>
  );
}

export function KarProJoinForm({
  chainId,
  onSuccess,
  otherActiveChainIds = [],
}: {
  chainId: number;
  onSuccess: () => void;
  otherActiveChainIds?: readonly number[];
}) {
  const { account, svmWallet } = useActiveAccount();
  const { ports: depositPorts, disclosure: depositDisclosure } =
    useStorageDepositPorts(svmWallet);
  const { evmSignMessage } = depositPorts;
  const admission = admitSurface(account, "kar_pro_join", chainId);
  const address = admitSurfaceEvmAddress(admission);
  const { writeContractAsync } = useEvmWriteContract();
  const { runTx, phase: txPhase, error: txSyncError, syncLagged } = useTxSync(chainId);
  const wagmiChain = evmWagmiChain(chainId);
  const wc = wagmiChain.ok ? wagmiChain.chainId : undefined;

  const [step, setStep] = useState<1 | 2>(1);
  const [fields, setFields] = useState<KarProProfileFieldValues>({
    categoryIndex: 0,
    name: "",
    slug: "",
    description: "",
    website: "",
    location: null,
  });
  const [slugAvailability, setSlugAvailability] = useState<SlugAvailabilityStatus>("idle");
  const [loadingPhase, setLoadingPhase] = useState<LoadingPhase>("idle");
  const [error, setError] = useState<string | null>(null);

  const resolvedEip155 = resolveEvmChain(chainId);
  const eip155 = resolvedEip155.ok ? resolvedEip155.chainId : undefined;
  const staking = eip155 != null ? karProStakingAddress(eip155) : undefined;

  const { minStake, stakeLabel } = useMinStakeNative(
    isSurfaceAdmissionAvailable(admission) ? chainId : undefined,
  );
  const isBusy = loadingPhase !== "idle" || txPhase !== "idle";
  const stakeReady = minStake !== undefined;

  if (!isSurfaceAdmissionAvailable(admission)) {
    return (
      <SurfaceAdmissionRefusalView
        refusal={admission}
        disconnectedTitle="Connect a wallet to join KarPro."
        variant="content"
        level="A"
      />
    );
  }

  const onContinue = () => {
    if (!fields.name.trim()) {
      setError("Enter a display name.");
      return;
    }
    const slug = fields.slug.trim();
    if (!slug) {
      setError("Enter a pro URL slug.");
      return;
    }
    if (!SLUG_PATTERN.test(slug)) {
      setError("Pro URL must use lowercase letters, numbers, and hyphens only.");
      return;
    }
    if (slugAvailability !== "available") {
      setError(
        slugAvailability === "taken"
          ? "That pro URL is already taken."
          : slugAvailability === "error"
            ? "Could not check that pro URL. Try again."
            : "Choose an available pro URL before continuing.",
      );
      return;
    }
    setError(null);
    setStep(2);
  };

  const onStake = async () => {
    if (!staking || !fields.name.trim() || !fields.slug.trim() || minStake === undefined) return;
    setError(null);

    try {
      setLoadingPhase("uploading");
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

      setLoadingPhase("idle");
      const result = await runTx(
        () =>
          writeContractAsync({
            address: staking,
            abi: KarProStakingAbi,
            functionName: "becomeVerifierNative",
            args: [fields.categoryIndex, fields.name.trim(), metadataUri],
            value: minStake,
            chainId: wc,
          }),
        {
          mapError: txErrorMessage,
        },
      );
      if (result.ok) onSuccess();
    } catch (err) {
      setLoadingPhase("idle");
      setError(txErrorMessage(err));
    }
  };

  if (step === 1) {
    return (
      <div className="space-y-6">
        <JoinNetworkContext chainId={chainId} otherActiveChainIds={otherActiveChainIds} />
        <KarProProfileFields
          values={fields}
          onChange={setFields}
          disabled={isBusy}
          ownerAddress={address}
          onSlugAvailabilityChange={setSlugAvailability}
        />
        {(error ?? txSyncError) && (
          <p role="alert" className="font-sans text-fluid-sm text-status-error">
            {error ?? txSyncError}
          </p>
        )}
        {syncLagged && (
          <p role="status" className="font-sans text-xs text-text-tertiary">
            {TX_SYNC_LAG_ADVISORY}
          </p>
        )}
        <Button type="button" variant="ghost" disabled={isBusy} onClick={onContinue}>
          Continue →
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <JoinNetworkContext chainId={chainId} otherActiveChainIds={otherActiveChainIds} />
      <article className="rounded-md border border-border-default bg-bg-card p-6">
        <p className="font-sans text-fluid-sm text-text-secondary">Profile summary</p>
        <p className="mt-2 font-sans text-base font-medium text-text-primary">{fields.name.trim()}</p>
        <p className="mt-1 font-mono text-xs uppercase tracking-wider text-text-secondary">
          {categoryIndexToLabel(fields.categoryIndex)}
        </p>
        <p className="mt-3 font-mono text-sm text-text-secondary">
          Your showroom: kargain.com/pro/{fields.slug.trim()}
        </p>
      </article>

      <div className="space-y-2">
        <p className="font-sans text-base text-text-primary">
          <span className="font-mono tabular-nums">{stakeLabel} ETH</span>
          {" — fully refundable anytime"}
        </p>
        <ul className="list-disc space-y-1 pl-5 font-sans text-fluid-sm text-text-secondary">
          <li>No lock period</li>
          <li>Refundable after leave — 14-day unbond, then claim</li>
          <li>Your verification history stays on-chain permanently</li>
        </ul>
      </div>

      <div className="flex flex-col gap-3">
        <Button
          type="button"
          disabled={isBusy || !staking || !stakeReady}
          aria-busy={isBusy}
          onClick={() => void onStake()}
        >
          {loadingPhase === "uploading"
            ? "Uploading profile…"
            : txPhase === "indexing"
              ? "Confirming…"
              : txPhase !== "idle"
              ? "Confirming transaction…"
              : `Stake ${stakeLabel} ETH & become KarPro`}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={isBusy}
          onClick={() => {
            setStep(1);
            setError(null);
          }}
        >
          Back
        </Button>
        {(error ?? txSyncError) && (
          <p role="alert" className="font-sans text-fluid-sm text-status-error">
            {error ?? txSyncError}
          </p>
        )}
        {syncLagged && (
          <p role="status" className="font-sans text-xs text-text-tertiary">
            {TX_SYNC_LAG_ADVISORY}
          </p>
        )}
      </div>
      <StorageDepositDisclosureDialog {...depositDisclosure} />
    </div>
  );
}
