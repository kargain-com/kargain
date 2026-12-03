import { allStorageReadGatewayBases } from "@/lib/storage/storage-service-rows";

/** Content-addressed Arweave bytes — same immutability class as metadata. */
export const CONTENT_IMAGE_MINIMUM_CACHE_TTL_SECONDS = 31_536_000;

function hostnameFromGatewayBase(base: string): string | null {
  const trimmed = base.trim().replace(/\/$/, "");
  if (!trimmed) return null;
  try {
    const withProtocol = trimmed.includes("://")
      ? trimmed
      : `https://${trimmed}`;
    return new URL(withProtocol).hostname;
  } catch {
    return null;
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | null {
  for (const v of values) {
    if (v == null) continue;
    const t = v.trim();
    if (t.length > 0) return t;
  }
  return null;
}

/**
 * Hosts allowed for `next/image` remote optimization.
 * Defaults from the storage plan; env override host appended when parseable.
 *
 * Kept free of runtime-only deps beyond the plan module so `next.config.ts`
 * can load this at build.
 */
export function contentImageRemoteHosts(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const hosts = new Set<string>();
  for (const base of allStorageReadGatewayBases()) {
    const host = hostnameFromGatewayBase(base);
    if (host) hosts.add(host);
  }
  const override = firstNonEmpty(
    env.NEXT_PUBLIC_ARWEAVE_GATEWAY,
    env.ARWEAVE_GATEWAY,
  );
  if (override) {
    const host = hostnameFromGatewayBase(override);
    if (host) hosts.add(host);
  }
  return [...hosts].sort();
}

export function contentImageRemotePatterns(
  env: NodeJS.ProcessEnv = process.env,
): Array<{ protocol: "https"; hostname: string; pathname: string }> {
  return contentImageRemoteHosts(env).map((hostname) => ({
    protocol: "https" as const,
    hostname,
    pathname: "/**",
  }));
}
