import {
  buildChallengeJudgedBody,
  buildChallengeOpenedBody,
  buildPassportDisputedBody,
  buildPassportMintedBody,
  buildPassportUriUpdatedBody,
  buildPassportVerifiedBody,
  buildProgramDataLine,
  buildRecordAppendedBody,
  buildVerificationResetBody,
  CHALLENGE_JUDGED_DISC,
  CHALLENGE_OPENED_DISC,
  globalTokenId,
  PASSPORT_DISPUTED_DISC,
  PASSPORT_MINTED_DISC,
  PASSPORT_URI_UPDATED_DISC,
  PASSPORT_VERIFIED_DISC,
  RECORD_APPENDED_DISC,
  VERIFICATION_RESET_DISC,
} from "./borsh-fixtures.js";

/** Test fixture program id — kar-passport stand-in for invoke-stack tests. */
export const FIXTURE_PASSPORT_PROGRAM = "11111111111111111111111111111112";

export const FIXTURE_NAMESPACE = 2_000_040_168;

export const FIXTURE_FOLLOWED_PROGRAMS = [
  {
    slug: "kar-passport",
    programId: FIXTURE_PASSPORT_PROGRAM,
    evidenceKey: "kar_passport",
    deploySlot: 500_000,
  },
] as const;

export const FIXTURE_TOKEN_ID = globalTokenId(FIXTURE_NAMESPACE, 42);

/** PassportMinted with to, tokenId, uri (manifest field order). */
export function passportMintedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
  uri = "ar://svm-mint-uri",
): string {
  return buildProgramDataLine({
    discriminatorHex: PASSPORT_MINTED_DISC,
    body: buildPassportMintedBody({ tokenId, uri }),
  });
}

export function recordAppendedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
): string {
  return buildProgramDataLine({
    discriminatorHex: RECORD_APPENDED_DISC,
    body: buildRecordAppendedBody({
      tokenId,
      recordType: "attestation",
      description: "cross-network fixture",
      evidenceCID: "ar://svm-attestation",
    }),
  });
}

export function passportUriUpdatedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
  newUri = "ar://svm-uri-v1",
): string {
  return buildProgramDataLine({
    discriminatorHex: PASSPORT_URI_UPDATED_DISC,
    body: buildPassportUriUpdatedBody({
      tokenId,
      newUri,
    }),
  });
}

export function passportVerifiedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
): string {
  return buildProgramDataLine({
    discriminatorHex: PASSPORT_VERIFIED_DISC,
    body: buildPassportVerifiedBody({ tokenId }),
  });
}

export function passportDisputedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
): string {
  return buildProgramDataLine({
    discriminatorHex: PASSPORT_DISPUTED_DISC,
    body: buildPassportDisputedBody({ tokenId }),
  });
}

export function challengeOpenedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
): string {
  return buildProgramDataLine({
    discriminatorHex: CHALLENGE_OPENED_DISC,
    body: buildChallengeOpenedBody({ subjectId: tokenId }),
  });
}

export function challengeJudgedProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
  outcome = 1,
): string {
  return buildProgramDataLine({
    discriminatorHex: CHALLENGE_JUDGED_DISC,
    body: buildChallengeJudgedBody({ subjectId: tokenId, outcome }),
  });
}

export function verificationResetProgramDataLine(
  tokenId: bigint = FIXTURE_TOKEN_ID,
): string {
  return buildProgramDataLine({
    discriminatorHex: VERIFICATION_RESET_DISC,
    body: buildVerificationResetBody({ tokenId }),
  });
}

export const FIXTURE_BLOCK_ENTITY_MINT = {
  slot: 500_001,
  transactions: [
    {
      signature: "fixtureSigMint111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportMintedProgramDataLine(),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

export const FIXTURE_METADATA_JSON = {
  vin: "SVMFIXTUREVIN001",
  make: "Fixture",
  model: "SVM",
  year: 2024,
  mileageKm: 12000,
  fuelType: "electric",
  bodyType: "sedan",
  transmission: "automatic",
  condition: "used",
  vehicleType: "car",
  colour: "blue",
  coverPhotoUri: "ar://fixture-cover",
  locationPlaceId: "place-fixture-1",
};

export function fixtureMetadataFetcher() {
  return async (uri: string) => ({
    status: "captured" as const,
    rawJson: { ...FIXTURE_METADATA_JSON, uri },
    denorm: {
      vin: FIXTURE_METADATA_JSON.vin,
      make: FIXTURE_METADATA_JSON.make,
      model: FIXTURE_METADATA_JSON.model,
      year: FIXTURE_METADATA_JSON.year,
      mileageKm: FIXTURE_METADATA_JSON.mileageKm,
      fuelType: FIXTURE_METADATA_JSON.fuelType,
      bodyType: FIXTURE_METADATA_JSON.bodyType,
      transmission: FIXTURE_METADATA_JSON.transmission,
      condition: FIXTURE_METADATA_JSON.condition,
      vehicleType: FIXTURE_METADATA_JSON.vehicleType,
      colour: FIXTURE_METADATA_JSON.colour,
      coverPhotoUri: FIXTURE_METADATA_JSON.coverPhotoUri,
      locationLabel: "",
      locationPlaceId: FIXTURE_METADATA_JSON.locationPlaceId,
      locationCountryCode: "",
    },
  });
}

export const FIXTURE_BLOCK = {
  slot: 500_000,
  transactions: [
    {
      signature: "fixtureSig111111111111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportMintedProgramDataLine(),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

export const FIXTURE_BLOCK_PROVENANCE = {
  slot: 500_010,
  transactions: [
    {
      signature: "fixtureSigProv111111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        recordAppendedProgramDataLine(),
        passportUriUpdatedProgramDataLine(),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

/** Second URI update on the same token — exercises cross-block inline replay state. */
export const FIXTURE_BLOCK_URI_V2 = {
  slot: 500_011,
  transactions: [
    {
      signature: "fixtureSigUriV2111111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportUriUpdatedProgramDataLine(FIXTURE_TOKEN_ID, "ar://svm-uri-v2"),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

export const FIXTURE_BLOCK_UNKNOWN_DISC = {
  slot: 500_001,
  transactions: [
    {
      signature: "fixtureSig222222222222222222222222222222222222222222222222222222",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        `Program data: ${Buffer.from("deadbeefdeadbeef0102030405060708", "hex").toString("base64")}`,
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

/**
 * Mint + verify + dispute open in one transaction; judged + reset in a second
 * transaction of the same block; URI update in a following block.
 */
export const FIXTURE_BLOCK_LIFECYCLE = {
  slot: 500_100,
  transactions: [
    {
      signature: "fixtureSigLifeA11111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportMintedProgramDataLine(FIXTURE_TOKEN_ID, "ar://svm-life-v1"),
        passportVerifiedProgramDataLine(),
        passportDisputedProgramDataLine(),
        challengeOpenedProgramDataLine(),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
    {
      signature: "fixtureSigLifeB11111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        challengeJudgedProgramDataLine(FIXTURE_TOKEN_ID, 1),
        verificationResetProgramDataLine(),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

export const FIXTURE_BLOCK_LIFECYCLE_URI = {
  slot: 500_101,
  transactions: [
    {
      signature: "fixtureSigLifeUri11111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportUriUpdatedProgramDataLine(FIXTURE_TOKEN_ID, "ar://svm-life-v2"),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};

/** Second namespace twin for scoped-replace isolation. */
export const FIXTURE_NAMESPACE_B = 2_000_040_169;
export const FIXTURE_TOKEN_ID_B = globalTokenId(FIXTURE_NAMESPACE_B, 7);

export const FIXTURE_BLOCK_NAMESPACE_B_MINT = {
  slot: 500_200,
  transactions: [
    {
      signature: "fixtureSigNsB1111111111111111111111111111111111111111111111111",
      metaErr: null,
      logMessages: [
        `Program ${FIXTURE_PASSPORT_PROGRAM} invoke [1]`,
        passportMintedProgramDataLine(FIXTURE_TOKEN_ID_B, "ar://svm-ns-b"),
        `Program ${FIXTURE_PASSPORT_PROGRAM} success`,
      ],
    },
  ],
};
