/** Default public Photon host — only referenced from this module + adapter tests. */
export const DEFAULT_PHOTON_BASE_URL = "https://photon.komoot.io";

export function resolvePhotonBaseUrl(
  envValue: string | undefined = process.env.PHOTON_BASE_URL,
): string {
  const raw = (envValue ?? "").trim() || DEFAULT_PHOTON_BASE_URL;
  return raw.replace(/\/+$/, "");
}

/** Fair-use identification for public Photon (komoot ToS); the URL is a contact, not an endpoint Kargain calls. */
export const PHOTON_USER_AGENT = "KargainGeo/1.0 (https://kargain.com)";
