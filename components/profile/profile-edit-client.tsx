"use client";

import { useActiveAccount, requireEvmSession } from "@/hooks/use-active-account";

import { CheckDoubleIcon } from "@/components/ui/icons";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useReadContract, useWalletClient } from "wagmi";

import { PlacePicker, type PlacePickerValue } from "@/components/geo/place-picker";
import { IdentityHeader } from "@/components/identity/identity-header";
import { MessagingSettingsSection } from "@/components/profile/messaging-settings-section";
import { LightningWalletSection } from "@/components/profile/lightning-wallet-section";
import { EvmSessionRefusal } from "@/components/shell/evm-session-refusal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useKarProVerifierProfile } from "@/hooks/use-kar-pro-verifier-profile";
import { useMinStakeNative } from "@/hooks/use-min-stake-native";
import { useNostrProfile } from "@/hooks/use-nostr-profile";
import {
  VerificationFeeDisplay,
  VerificationPaymentChips,
} from "@/components/verifier/verification-fee-display";
import { categoryLabel, monoLinkSm, sansLink } from "@/lib/design/instrument-classes";
import {
  isCompletePlaceSelection,
  parsePlaceSelection,
  placeSelectionLabel,
  type PlaceSelection,
} from "@/lib/geo/place-selection";
import { fetchKarProMetadata } from "@/lib/kar-pro/fetch-kar-pro-metadata";
import { categoryIndexToLabel } from "@/lib/kar-pro/kar-pro-metadata";
import { karProSectionHref } from "@/lib/kar-pro/kar-pro-section-url";
import { paymentMethodChipIds } from "@/lib/verifier/payment-methods";
import { KarProStakingAbi } from "@/lib/contracts/abis.generated";
import {
  buildProfileEditPatch,
  type ProfileEditFieldKey,
} from "@/lib/nostr/build-profile-edit-patch";
import { publishNostrProfile } from "@/lib/nostr/profile";
import { LightningAddressField, isLightningAddressInvalid } from "@/components/profile/lightning-address-field";
import { resolveKarProTargetChainId } from "@/lib/kar-pro/kar-pro-target-chain";
import { karProStakingAddress } from "@/lib/web3/deployment-addresses";
import { nativeUnitOf, commercialActive } from "@/lib/web3/commercial-active";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { eip155WhenWagmiOk } from "@/lib/web3/evm-wagmi-chrome";

const ABOUT_MAX = 280;

type SaveStatus = "idle" | "success" | "error";

function toPickerValue(selection: PlaceSelection | null): PlacePickerValue | null {
  if (!selection) return null;
  return {
    placeId: selection.placeId,
    countryCode: selection.countryCode,
    label: selection.label,
    city: selection.city,
    ...(selection.region ? { region: selection.region } : {}),
  };
}

function fromPickerValue(value: PlacePickerValue | null): PlaceSelection | null {
  if (!value) return null;
  const parsed = parsePlaceSelection(value);
  return parsed != null && isCompletePlaceSelection(parsed) ? parsed : null;
}

function SectionEyebrow({ children }: { children: string }) {
  return (
    <p className={categoryLabel}>{children}</p>
  );
}

function KarProReadoutRow({
  label,
  children,
  href,
  linkText,
}: {
  label: string;
  children: ReactNode;
  href: string;
  linkText: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-sans text-sm text-text-primary">{label}</p>
        {children}
      </div>
      <Link href={href} className={`${monoLinkSm} shrink-0 pt-0.5`}>
        {linkText}
      </Link>
    </div>
  );
}

export function ProfileEditClient() {
  const { account } = useActiveAccount();
  const evm = requireEvmSession(account);
  const address = evm.ok ? evm.address : undefined;
  const isConnected = evm.ok;
  const walletChainId = evm.ok ? evm.chainId : undefined;
  const { data: walletClient } = useWalletClient();
  const touchedRef = useRef<Set<ProfileEditFieldKey>>(new Set());
  const [dirty, setDirty] = useState(false);

  const [picture, setPicture] = useState("");
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const [website, setWebsite] = useState("");
  const [lud16, setLud16] = useState("");
  const [lud16Touched, setLud16Touched] = useState(false);
  const [location, setLocation] = useState<PlaceSelection | null>(null);
  const [karProLocationFetch, setKarProLocationFetch] = useState<{
    uri: string;
    label: string | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");

  const { profile, loading, refetch } = useNostrProfile(address);

  const chainId = resolveKarProTargetChainId(walletChainId);
  const wagmiChain = evmWagmiChain(chainId);
  const eip155 = eip155WhenWagmiOk(wagmiChain);
  const staking = eip155 != null ? karProStakingAddress(eip155) : undefined;
  const wc = chainId != null ? wagmiChain.ok ? wagmiChain.chainId : undefined : undefined;
  const verifierStatusEnabled = Boolean(staking && address && chainId != null);

  const { data: isActiveVerifier, isPending: verifierReadPending } = useReadContract({
    address: staking,
    abi: KarProStakingAbi,
    functionName: "isActiveVerifier",
    args: address ? [address] : undefined,
    chainId: wc,
    query: { enabled: verifierStatusEnabled },
  });

  const { profile: verifierProfile } = useKarProVerifierProfile(address, {
    isActiveVerifier: isActiveVerifier === true,
    chainId,
    syncWhileMissing: true,
  });
  const { stakeLabel } = useMinStakeNative(chainId ?? undefined);

  const verifierStatusPending = verifierStatusEnabled && verifierReadPending;
  const verifierActive = isActiveVerifier === true;
  const verifierResolvedNonVerifier = !verifierStatusPending && !verifierActive;
  const karProMetadataURI =
    verifierActive && verifierProfile?.metadataURI
      ? verifierProfile.metadataURI
      : null;
  const karProNamespace = verifierProfile?.chainId ?? null;

  useEffect(() => {
    if (!profile) return;
    if (!touchedRef.current.has("picture")) setPicture(profile.picture ?? "");
    if (!touchedRef.current.has("name")) setName(profile.name ?? "");
    if (!touchedRef.current.has("about")) setAbout(profile.about ?? "");
    if (!touchedRef.current.has("website")) setWebsite(profile.website ?? "");
    if (!touchedRef.current.has("lud16")) setLud16(profile.lud16 ?? "");
    if (!touchedRef.current.has("location")) {
      setLocation(profile.location ?? null);
    }
  }, [profile]);

  useEffect(() => {
    if (!karProMetadataURI || karProNamespace == null) return;
    let cancelled = false;
    void fetchKarProMetadata(karProMetadataURI, karProNamespace).then((meta) => {
      if (cancelled) return;
      setKarProLocationFetch({
        uri: karProMetadataURI,
        label: placeSelectionLabel(meta?.location ?? null),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [karProMetadataURI, karProNamespace]);

  const karProLocationLabel =
    karProMetadataURI != null && karProLocationFetch?.uri === karProMetadataURI
      ? karProLocationFetch.label
      : null;
  useEffect(() => {
    if (saveStatus === "idle") return;
    const delay = saveStatus === "success" ? 3000 : 4000;
    const timer = window.setTimeout(() => setSaveStatus("idle"), delay);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  const markTouched = useCallback((key: ProfileEditFieldKey) => {
    touchedRef.current.add(key);
    setDirty(true);
  }, []);

  const lud16Invalid = verifierResolvedNonVerifier && isLightningAddressInvalid(lud16);

  const onSave = useCallback(async () => {
    if (!walletClient || !address || saving) return;
    if (lud16Invalid) {
      setLud16Touched(true);
      return;
    }
    setSaving(true);
    setSaveStatus("idle");
    try {
      const patch = buildProfileEditPatch(
        touchedRef.current,
        { name, about, picture, website, lud16, location },
        verifierResolvedNonVerifier,
        verifierResolvedNonVerifier,
      );
      const ok = await publishNostrProfile(
        patch,
        address,
        {
          signMessage: (msg) => walletClient.signMessage({ message: msg }),
        },
      );
      if (ok) {
        setSaveStatus("success");
        void refetch();
      } else {
        setSaveStatus("error");
      }
    } finally {
      setSaving(false);
    }
  }, [
    walletClient,
    address,
    saving,
    name,
    about,
    picture,
    website,
    lud16,
    location,
    lud16Invalid,
    verifierResolvedNonVerifier,
    refetch,
  ]);

  if (!isConnected) {
    return (
      <div className="mx-auto max-w-md px-6 py-24 md:px-8">
        <EvmSessionRefusal
          cause={evm.cause}
          disconnectedTitle="Connect your wallet to edit your profile."
        />
      </div>
    );
  }

  if (!address) {
    return null;
  }

  return (
    <div className="mx-auto w-full max-w-lg space-y-8 px-6 py-24 text-text-primary md:px-8">
      <IdentityHeader
        wallet={address}
        karProName={verifierProfile?.name}
        karProCategory={verifierProfile?.category}
        isActiveVerifier={isActiveVerifier === true}
        proSlug={verifierProfile?.slug}
        showEditButton={false}
      />

      <div className="flex flex-col gap-8">
        {/* Section 1 — Personal profile */}
        <section className="flex flex-col gap-4">
          <SectionEyebrow>Personal profile</SectionEyebrow>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="avatar-url">Avatar</Label>
            <Input
              id="avatar-url"
              type="text"
              value={picture}
              placeholder="https:// or ar:// image URL"
              className="text-sm"
              onChange={(e) => {
                markTouched("picture");
                setPicture(e.target.value);
              }}
            />
            <p className="text-sm text-text-secondary">
              Paste any public image URL. Shown across Kargain.
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="display-name">Display name</Label>
            <Input
              id="display-name"
              type="text"
              value={name}
              maxLength={64}
              placeholder="Your name"
              className="text-sm"
              onChange={(e) => {
                markTouched("name");
                setName(e.target.value);
              }}
            />
            <p className="text-sm text-text-secondary">Shown when no ENS name is set.</p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="about">About</Label>
            <Textarea
              id="about"
              rows={3}
              value={about}
              maxLength={ABOUT_MAX}
              placeholder="A short bio"
              className="min-h-[7.5rem] text-sm"
              onChange={(e) => {
                markTouched("about");
                setAbout(e.target.value);
              }}
            />
            <p className="text-right text-xs text-text-secondary">
              {about.length}/{ABOUT_MAX}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="website">Website</Label>
            <Input
              id="website"
              type="url"
              value={website}
              maxLength={200}
              placeholder="https://"
              className="text-sm"
              onChange={(e) => {
                markTouched("website");
                setWebsite(e.target.value);
              }}
            />
          </div>

          {verifierActive ? (
            <div className="flex flex-col gap-1.5">
              <Label>Lightning address</Label>
              <p className="font-mono text-sm text-text-secondary">
                {profile?.lud16?.trim() || "—"}
              </p>
              <p className="font-sans text-sm text-text-secondary">
                <Link href={karProSectionHref("payments")} className={sansLink}>
                  Managed in KarPro settings
                </Link>
              </p>
            </div>
          ) : (
            <LightningAddressField
              id="lightning-address"
              value={lud16}
              touched={lud16Touched}
              disabled={saving || verifierStatusPending}
              helperText="Optional. Lets others pay you over Lightning, e.g. your verification fee. Format: name@domain."
              onChange={(value) => {
                markTouched("lud16");
                setLud16Touched(true);
                setLud16(value);
              }}
              onBlur={() => setLud16Touched(true)}
            />
          )}

          {verifierActive ? (
            <div className="flex flex-col gap-1.5">
              <Label>Location</Label>
              <p className="font-mono text-sm text-text-secondary">
                {karProLocationLabel ??
                  placeSelectionLabel(profile?.location ?? null) ??
                  "—"}
              </p>
              <p className="font-sans text-sm text-text-secondary">
                <Link href={karProSectionHref("profile")} className={sansLink}>
                  Managed in KarPro settings
                </Link>
              </p>
            </div>
          ) : (
            <PlacePicker
              id="profile-location"
              value={toPickerValue(location)}
              disabled={saving || verifierStatusPending}
              onChange={(next) => {
                markTouched("location");
                setLocation(fromPickerValue(next));
              }}
            />
          )}

          <div className="flex flex-col gap-3">
            <Button
              type="button"
              variant="primary"
              size="md"
              className="w-full md:w-auto"
              disabled={
                saving ||
                lud16Invalid ||
                loading ||
                verifierStatusPending ||
                !dirty
              }
              aria-busy={saving}
              onClick={() => void onSave()}
            >
              {saving ? "Saving…" : "Save profile"}
            </Button>

            {saveStatus !== "idle" && (
              <p
                role="status"
                aria-live="polite"
                className={`inline-flex items-center gap-2 text-sm ${
                  saveStatus === "success" ? "text-text-primary" : "text-status-error"
                }`}
              >
                {saveStatus === "success" && (
                  <>
                    <CheckDoubleIcon size={16} aria-hidden />
                    Profile saved
                  </>
                )}
                {saveStatus === "error" && "Could not save — try again"}
              </p>
            )}
          </div>
        </section>

        <MessagingSettingsSection />

        <LightningWalletSection />

        {/* Section 2 — Professional profile or Become KarPro */}
        {isActiveVerifier === true ? (
          <section className="flex flex-col gap-4">
            <SectionEyebrow>Professional profile</SectionEyebrow>
            <div className="divide-y divide-border-default">
              <KarProReadoutRow
                label="Business profile"
                href={karProSectionHref("profile")}
                linkText="Edit →"
              >
                <p className="font-sans text-sm text-text-primary">
                  {verifierProfile?.name?.trim() || "—"} ·{" "}
                  {categoryIndexToLabel(verifierProfile?.category ?? 5)}
                </p>
                <p className="font-mono text-sm text-text-secondary">
                  {verifierProfile?.slug?.trim() || "Not set"}
                </p>
              </KarProReadoutRow>
              <KarProReadoutRow
                label="Verification fee"
                href={karProSectionHref("fee")}
                linkText="Edit →"
              >
                {(() => {
                  const stack =
                    chainId != null ? commercialActive(chainId) : undefined;
                  if (stack == null) {
                    return (
                      <p className="font-mono text-sm text-text-secondary">—</p>
                    );
                  }
                  return (
                    <VerificationFeeDisplay
                      feeWei={verifierProfile?.verificationFee ?? 0n}
                      nativeUnit={nativeUnitOf(stack)}
                      primaryClassName="font-mono text-sm text-text-primary tabular-nums"
                    />
                  );
                })()}
              </KarProReadoutRow>
              <KarProReadoutRow
                label="Payments"
                href={karProSectionHref("payments")}
                linkText="Edit →"
              >
                {loading || paymentMethodChipIds(profile).length === 0 ? (
                  <p className="text-sm text-text-secondary">—</p>
                ) : (
                  <VerificationPaymentChips profile={profile} />
                )}
              </KarProReadoutRow>
              <KarProReadoutRow
                label="Membership"
                href={karProSectionHref("membership")}
                linkText="Manage →"
              >
                <p className="font-mono text-sm tabular-nums text-text-primary">
                  {stakeLabel} ETH staked
                </p>
              </KarProReadoutRow>
            </div>
          </section>
        ) : (
          <section className="flex flex-col gap-4">
            <SectionEyebrow>Become a KarPro verifier</SectionEyebrow>
            <p className="text-sm text-text-secondary">
              Stake {stakeLabel} ETH to become a verified professional on Kargain. Earn trust, verify
              passports, and get a professional showroom.
            </p>
            <Button variant="secondary" size="sm" className="w-fit" asChild>
              <Link href="/kar-pro">Learn more</Link>
            </Button>
          </section>
        )}
      </div>
    </div>
  );
}
