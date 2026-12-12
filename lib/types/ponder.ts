export type PassportStatus = "UNVERIFIED" | "VERIFIED" | "DISPUTED";

export type { CustodyUnresolvedCause } from "@/lib/custody/normalized-event";
import type { CustodyUnresolvedCause } from "@/lib/custody/normalized-event";
import type { ProtocolOwner } from "@/lib/web3/protocol-address";
import type { VinCheck } from "@/lib/passport/vin-check";

export type ListingStatus = "active" | "sold";

/** Denormalized passport fields shared across list/detail API rows. */
export type PassportDenormFields = {
  passportStatus: PassportStatus;
  verifier: `0x${string}`;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileageKm: number;
  fuelType: string;
  bodyType: string;
  transmission: string;
  tokenUri: string;
  vinCheck: VinCheck;
  lastMetadataChangeAt: string;
  verificationResetCount: number;
  hadDispute: boolean;
  lastDisputeResolvedAt: string;
};

export type PassportRow = {
  chainId: number;
  tokenId: string;
  owner: `0x${string}`;
  status: PassportStatus;
  verifier: `0x${string}`;
  tokenUri: string;
  vinCheck: VinCheck;
} & Pick<
  PassportDenormFields,
  "vin" | "make" | "model" | "year" | "mileageKm" | "fuelType" | "bodyType" | "transmission"
>;

export type ListingRow = {
  chainId: number;
  tokenId: string;
  seller: `0x${string}`;
  /** Fiat price in 1e8 units (on-chain listing price). */
  priceNative: string;
  fiatCurrency: number;
  /** Marketplace listing lifecycle (active vs sold). */
  listingStatus: ListingStatus;
  tokenUri: string;
  title: string;
  imageUrl: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
  mileageKm: number | null;
  updatedAtBlock: string;
  listedBlockTimestamp: string;
} & Pick<
  PassportDenormFields,
  | "passportStatus"
  | "verifier"
  | "vinCheck"
  | "fuelType"
  | "bodyType"
  | "transmission"
>;

export type VerifierRow = {
  id?: string;
  address: `0x${string}`;
  category: number;
  name: string;
  slug: string;
  metadataURI: string;
  stakeAsset?: string;
  stakeAmount?: string;
  active: boolean;
  joinedAt?: string;
  leftAt?: string;
  verificationCount: number;
};

export type PonderListingsResponse = {
  listings: ListingRow[];
  total: number;
  page: number;
  totalPages: number;
};

export type PonderPassportsResponse = {
  passports: PassportRow[];
  total: number;
  page?: number;
};

export type PonderProfilePassportsResponse = {
  passports: PassportRow[];
};

export type PonderProfileListingsResponse = {
  listings: ListingRow[];
};

export type PonderVerifiersResponse = {
  verifiers: VerifierRow[];
};

export type PonderHealthResponse = {
  status: "ok";
  chain: number;
  latestBlock: number;
};

export type PonderErrorCode =
  | "PONDER_NOT_CONFIGURED"
  | "PONDER_UNAVAILABLE"
  | "PONDER_MALFORMED_RESPONSE";

export type PonderPassportRecord = {
  id: string;
  tokenId: string;
  author: string;
  recordType: string;
  description: string;
  evidenceCID: string;
  timestamp: string;
};

export type PonderUriHistoryEntry = {
  id: string;
  tokenId: string;
  previousUri: string;
  newUri: string;
  author: string;
  verificationReset: boolean;
  timestamp: string;
};

export type PonderPassportDetail = {
  id: string;
  /** Origin / mint home chain (SPEC §I.12.8). */
  chainId: number;
  /** Declared mint-observation discriminant — never inferred from empty fields. */
  entityOrigin: "minted" | "pre_mint";
  /** Where the token lives now — commerce RPCs use this when resolved. */
  custodyChain: number | null;
  /** Present when custody fold is incomplete — never invent a chain id. */
  custodyUnresolved?: CustodyUnresolvedCause | null;
  /** Entity owner — minted at parse; dual-VM (hex or base58). */
  owner: ProtocolOwner;
  status: PassportStatus;
  verifier: string;
  verifiedAt: string;
  tokenUri: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileageKm: number;
  lastDisputer: string;
  disputeReason: string;
  disputeWithdrawnAt: string;
  lastVerificationResetAt: string;
  vinCheck: VinCheck;
  lastMetadataChangeAt: string;
  verificationResetCount: number;
  hadDispute: boolean;
  lastDisputeResolvedAt: string;
  /** confirm | reject | expire | withdraw | "" */
  lastDisputeTerminal: string;
  disputeOpenedAt: string;
  fuelType: string;
  bodyType: string;
  transmission: string;
  createdAt: string;
  updatedAt: string;
  records: PonderPassportRecord[];
  uriHistory: PonderUriHistoryEntry[];
};

export type PonderListingDetail = {
  id: string;
  tokenId: string;
  seller: string;
  fiatPrice1e8: string;
  fiatCurrency: number;
  active: boolean;
  listedAt: string;
  passportStatus: PassportStatus;
  verifier: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileageKm: number;
  fuelType: string;
  bodyType: string;
  transmission: string;
  tokenUri: string;
  vinCheck: VinCheck;
};

export type PonderVerifierDetail = {
  address: string;
  identity: { category: number; name: string; slug: string; metadataURI: string };
  stake: { asset: number; amount: string; active: boolean };
  joinedAt: string;
  leftAt: string;
  verificationCount: number;
  verifiedPassports: PonderPassportDetail[];
};

export type PonderVerifierAttestation = {
  tokenId: string;
  description: string;
  evidenceCID: string;
  timestamp: string;
};

export type PonderVerifierAttestationsResponse = {
  attestations: PonderVerifierAttestation[];
  total: number;
  limit: number;
  offset: number;
};

export type PonderAgentAuthorization = {
  tokenId: string;
  agent: string;
  /** Present on owner-scoped authorization routes. */
  owner?: string;
  expiry: string;
  ownerMinPrice1e8: string;
  active: boolean;
  hasActiveListing: boolean;
};

export type PonderAgentAuthorizationsResponse = {
  authorizations: PonderAgentAuthorization[];
  total: number;
  page: number;
  limit: number;
};

export type PonderAgentListingRaw = {
  id?: string;
  tokenId?: string;
  chainId?: number;
  seller?: string;
  fiatPrice1e8?: string | number;
  fiatCurrency?: number;
  currencyCode?: string;
  active?: boolean;
  listedAt?: string | number;
  passportStatus?: string;
  make?: string;
  model?: string;
  year?: number;
  mileageKm?: number;
  fuelType?: string;
  bodyType?: string;
  transmission?: string;
  tokenUri?: string;
  coverPhotoUri?: string;
  vinCheck?: VinCheck;
  verifier?: string;
  agent?: string;
  lastDisputer?: string;
  agentFeeBps?: number;
  ownerMinPrice1e8?: string;
  returnRequestedAt?: string;
  externalPaymentConfirmedAt?: string;
};

export type PonderAgentListingsResponse = {
  listings: PonderAgentListingRaw[];
  total: number;
  page: number;
  limit: number;
};
