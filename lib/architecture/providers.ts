/**
 * Provider registry — one entry per external endpoint base.
 *
 * Executable companion of `docs/engineering/providers.md` (ids kept equal by
 * `test/provider-registry-policy.test.ts`). Every `http(s)` / `ws(s)` literal in
 * product code, workflow YAML and tracked shell scripts matches exactly one base
 * and lives only in that entry's owner (`test/provider-host-policy.test.ts`).
 * Loopback addresses are exempt.
 *
 * `base` is an origin, or origin + path prefix where one origin serves several
 * parties (for example `github.com/<owner>/<repo>`). It is `null` only where an
 * SDK, on-chain registry or env owns the hosts and no URL literal exists in the
 * repository.
 *
 * Canaries: `lib/architecture/provider-canaries/`. Every entry has a canary or a
 * recorded reason why not.
 */

import { DEFAULT_PHOTON_BASE_URL } from "../geo/photon-config";
import { BASE_SEPOLIA_STACK } from "../web3/commercial-active";

export type ProviderClass = "provider" | "first-party" | "link" | "network";

export const PROVIDER_CANARY_IDS = [
  "turbo-payment",
  "turbo-upload",
  "gateway",
  "metadata-status",
  "indexer-liveness",
  "vincent",
  "evm-rpc",
  "chainlink",
  "photon",
  "coingecko",
  "chain-icons",
  "layerzero-wire",
  "osm",
] as const;

export type ProviderCanaryId = (typeof PROVIDER_CANARY_IDS)[number];

export type ProviderEntry = {
  id: string;
  /** Origin, or origin+path prefix when one origin serves several parties. `null`: no URL literal in the repository. */
  base: string | null;
  /** Repo-relative path of the single owner module. */
  ownerModule: string;
  /**
   * Further repo-relative files that hold the base because they cannot import
   * the owner (workflow YAML, shell). A recorded co-holder, not debt.
   */
  ownerFiles?: readonly string[];
  class: ProviderClass;
  /** Canary id, or null. */
  canary: ProviderCanaryId | null;
  /** Required when `canary` is null. */
  noCanaryReason?: string;
  /** Check that covers an env-configured endpoint with no in-repo URL. */
  coveredBy?: string;
};

const STORAGE_ROWS = "lib/storage/storage-service-rows.ts";
const NO_HTTP_HEALTH =
  "Ephemeral websocket; no keyless HTTP health to probe.";

export const PROVIDERS: readonly ProviderEntry[] = [
  // --- Turbo storage services and read gateways (rows own the bases) ---
  {
    id: "turbo-ardrive-upload",
    base: "https://upload.ardrive.io",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "turbo-upload",
  },
  {
    id: "turbo-ardrive-payment",
    base: "https://payment.ardrive.io",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "turbo-payment",
  },
  {
    id: "turbo-ario-upload",
    base: "https://upload.services.ar-io.dev",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "turbo-upload",
  },
  {
    id: "turbo-ario-payment",
    base: "https://payment.services.ar-io.dev",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "turbo-payment",
  },
  {
    id: "gateway-turbo",
    base: "https://turbo-gateway.com",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "gateway",
  },
  {
    id: "gateway-arweave",
    base: "https://arweave.net",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    canary: "gateway",
  },
  {
    id: "gateway-ario-sandbox",
    base: "https://ar-io.dev",
    ownerModule: STORAGE_ROWS,
    class: "provider",
    // Ephemeral gateway: capture health via /metadata-status (ADR 0020 amendment).
    canary: "metadata-status",
  },
  // --- Vincent dataset ---
  {
    id: "vincent-irys-gateway",
    base: "https://testnet-gateway.irys.xyz",
    ownerModule: "lib/passport/vincent-dataset.ts",
    class: "provider",
    canary: "vincent",
  },
  {
    id: "vincent-irys-graphql",
    base: "https://uploader.irys.xyz",
    ownerModule: "lib/passport/vincent-dataset.ts",
    class: "provider",
    canary: "vincent",
  },
  // --- Geocoding, rates, icons, map ---
  {
    id: "photon",
    base: DEFAULT_PHOTON_BASE_URL,
    ownerModule: "lib/geo/photon-config.ts",
    class: "provider",
    canary: "photon",
  },
  {
    id: "kargain-site",
    base: "https://kargain.com",
    ownerModule: "lib/geo/photon-config.ts",
    class: "first-party",
    canary: null,
    noCanaryReason:
      "Contact URL in a request header; Kargain never calls it from this module.",
  },
  {
    id: "coingecko",
    base: "https://api.coingecko.com",
    ownerModule: "lib/marketplace/coingecko-rates.ts",
    class: "provider",
    canary: "coingecko",
  },
  {
    id: "chain-icons",
    base: "https://raw.githubusercontent.com/trustwallet/assets",
    ownerModule: "lib/web3/chain-icon-url.ts",
    class: "provider",
    canary: "chain-icons",
  },
  {
    id: "openstreetmap",
    base: "https://www.openstreetmap.org",
    ownerModule: "lib/geo/osm-embed-url.ts",
    class: "provider",
    canary: "osm",
  },
  // --- Messaging ---
  {
    id: "xmtp",
    base: null,
    ownerModule: "lib/messaging/xmtp-env.ts",
    class: "provider",
    canary: null,
    noCanaryReason: "SDK-owned hosts; no keyless HTTP probe without env",
  },
  // --- LayerZero ---
  {
    id: "layerzero-metadata",
    base: "https://metadata.layerzero-api.com",
    ownerModule: "scripts/lib/layerzero-metadata.ts",
    class: "provider",
    canary: "layerzero-wire",
  },
  {
    id: "layerzero-scan-ui",
    base: "https://testnet.layerzeroscan.com",
    ownerModule: "lib/web3/bridge/bridge-config.ts",
    class: "link",
    canary: "layerzero-wire",
  },
  {
    id: "layerzero-scan-api",
    base: "https://scan-testnet.layerzero-api.com",
    ownerModule: "scripts/lib/layerzero-scan-api.ts",
    class: "provider",
    canary: null,
    noCanaryReason:
      "Queried per message guid during smoke runs; no fixed keyless request exists.",
  },
  // --- Chainlink (on-chain feeds; no URL) ---
  {
    id: "chainlink",
    base: null,
    ownerModule: "lib/web3/commercial-active.ts",
    class: "provider",
    canary: "chainlink",
  },
  // --- Kargain first-party and links ---
  {
    id: "kargain-indexer",
    base: "https://ponder.kargain.com",
    ownerModule: "lib/web3/ponder-public-origin.ts",
    class: "first-party",
    canary: "indexer-liveness",
  },
  {
    id: "kargain-repository",
    base: "https://github.com/kargain-com/kargain",
    ownerModule: "lib/site/kargain-repository.ts",
    ownerFiles: [".github/ISSUE_TEMPLATE/config.yml"],
    class: "link",
    canary: null,
    noCanaryReason: "Link-out to the public repository; no behaviour to conform.",
  },
  {
    id: "kargain-kips",
    base: "https://github.com/kargain-com/kips",
    ownerModule: "lib/site/kargain-repository.ts",
    class: "link",
    canary: null,
    noCanaryReason: "Link-out to the public proposals repository.",
  },
  {
    id: "agave-releases",
    base: "https://github.com/anza-xyz/agave",
    ownerModule: "lib/architecture/agave-pin.ts",
    class: "provider",
    canary: null,
    noCanaryReason:
      "Release archive is verified against the pinned sha256 at every CI install.",
  },
  {
    id: "gitleaks-releases",
    base: "https://github.com/gitleaks/gitleaks",
    ownerModule: ".github/workflows/ci.yml",
    class: "provider",
    canary: null,
    noCanaryReason:
      "Release archive is verified against the pinned sha256 at every CI install.",
  },
  {
    id: "bridge-base",
    base: "https://bridge.base.org",
    ownerModule: "lib/marketplace/bridge-links.ts",
    class: "link",
    canary: null,
    noCanaryReason: "Link-out to a third-party bridge UI; Kargain sends no request.",
  },
  // --- Nostr relays ---
  {
    id: "nostr-relay-kargain",
    base: "wss://relay.kargain.com",
    ownerModule: "lib/nostr/relays.ts",
    class: "first-party",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  {
    id: "nostr-relay-damus",
    base: "wss://relay.damus.io",
    ownerModule: "lib/nostr/relays.ts",
    ownerFiles: ["scripts/relay-sync.sh"],
    class: "provider",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  {
    id: "nostr-relay-nostr-band",
    base: "wss://relay.nostr.band",
    ownerModule: "lib/nostr/relays.ts",
    class: "provider",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  {
    id: "nostr-relay-nos-lol",
    base: "wss://nos.lol",
    ownerModule: "lib/nostr/relays.ts",
    ownerFiles: ["scripts/relay-sync.sh"],
    class: "provider",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  {
    id: "nostr-relay-snort",
    base: "wss://relay.snort.social",
    ownerModule: "lib/nostr/relays.ts",
    class: "provider",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  {
    id: "nostr-relay-primal",
    base: "wss://relay.primal.net",
    ownerModule: "lib/nostr/relays.ts",
    class: "provider",
    canary: null,
    noCanaryReason: NO_HTTP_HEALTH,
  },
  // --- EVM RPC (network class) ---
  {
    id: "rpc-base-sepolia-official",
    base: "https://sepolia.base.org",
    ownerModule: "lib/web3/supported-chains.ts",
    class: "network",
    canary: "evm-rpc",
  },
  {
    id: "rpc-ethereum-sepolia-publicnode",
    base: "https://ethereum-sepolia-rpc.publicnode.com",
    ownerModule: "lib/web3/supported-chains.ts",
    class: "network",
    canary: "evm-rpc",
  },
  {
    id: "rpc-base-sepolia-publicnode",
    base: "https://base-sepolia-rpc.publicnode.com",
    ownerModule: "lib/web3/sepolia-addresses.ts",
    ownerFiles: ["lib/architecture/erpc-upstream-config.ts"],
    class: "network",
    canary: "evm-rpc",
  },
  {
    id: "rpc-ethereum-mainnet-publicnode",
    base: "https://ethereum.publicnode.com",
    ownerModule: "lib/web3/wagmi-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Wallet-connector transport for Ethereum mainnet; not a commercial network, so the registry has no chain id row to compare.",
  },
  {
    id: "rpc-solana-devnet-public",
    base: "https://api.devnet.solana.com",
    ownerModule: "lib/web3/svm-rpc.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Product and ingest Solana RPC are env-only; the tooling default is a recorded debt of the network table.",
  },
  {
    id: "rpc-erpc-writer",
    base: null,
    ownerModule: "lib/architecture/erpc-writer-transport.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Internal Compose URL (http://erpc:…/main/evm/<chainId>); no public host. Upstreams are owned by erpc-upstream-config and admitted by pnpm ponder:rpc-probe.",
    coveredBy: "pnpm ponder:rpc-probe",
  },
  // --- eRPC commercial upstreams (ADR 0022) ---
  {
    id: "rpc-erpc-base-sepolia-thirdweb",
    base: "https://84532.rpc.thirdweb.com",
    ownerModule: "lib/architecture/erpc-upstream-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Admitted by pnpm erpc:upstream-probe against the production eRPC upstream table.",
    coveredBy: "pnpm erpc:upstream-probe",
  },
  {
    id: "rpc-erpc-base-sepolia-tenderly",
    base: "https://base-sepolia.gateway.tenderly.co",
    ownerModule: "lib/architecture/erpc-upstream-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Admitted by pnpm erpc:upstream-probe against the production eRPC upstream table.",
    coveredBy: "pnpm erpc:upstream-probe",
  },
  {
    id: "rpc-erpc-ethereum-sepolia-tenderly",
    base: "https://sepolia.gateway.tenderly.co",
    ownerModule: "lib/architecture/erpc-upstream-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Admitted by pnpm erpc:upstream-probe against the production eRPC upstream table.",
    coveredBy: "pnpm erpc:upstream-probe",
  },
  {
    id: "rpc-erpc-ethereum-sepolia-drpc",
    base: "https://sepolia.drpc.org",
    ownerModule: "lib/architecture/erpc-upstream-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Admitted by pnpm erpc:upstream-probe against the production eRPC upstream table.",
    coveredBy: "pnpm erpc:upstream-probe",
  },
  {
    id: "rpc-erpc-ethereum-sepolia-thirdweb",
    base: "https://11155111.rpc.thirdweb.com",
    ownerModule: "lib/architecture/erpc-upstream-config.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Admitted by pnpm erpc:upstream-probe against the production eRPC upstream table.",
    coveredBy: "pnpm erpc:upstream-probe",
  },
  // --- Explorers and explorer API (network class) ---
  {
    id: "explorer-basescan-sepolia",
    base: BASE_SEPOLIA_STACK.explorerBaseUrl,
    ownerModule: "lib/web3/commercial-active.ts",
    class: "network",
    canary: null,
    noCanaryReason: "Explorer link-out; Kargain sends no request.",
  },
  {
    id: "explorer-etherscan-sepolia",
    base: "https://sepolia.etherscan.io",
    ownerModule: "lib/web3/commercial-active.ts",
    class: "network",
    canary: null,
    noCanaryReason: "Explorer link-out; Kargain sends no request.",
  },
  {
    id: "explorer-solana",
    base: "https://explorer.solana.com",
    ownerModule: "lib/web3/commercial-active.ts",
    class: "network",
    canary: null,
    noCanaryReason: "Explorer link-out; Kargain sends no request.",
  },
  {
    id: "etherscan-api",
    base: "https://api.etherscan.io",
    ownerModule: "scripts/lib/etherscan-api.ts",
    class: "network",
    canary: null,
    noCanaryReason:
      "Contract verification tooling; the API needs a key, and canaries use none.",
  },
];

export const PROVIDER_IDS: readonly string[] = PROVIDERS.map((p) => p.id);

/**
 * Recorded (file, base) pairs where a registered base appears outside its
 * owner. The set can only shrink: #34 owns the network entries.
 */
export const PROVIDER_HOST_DEBT: readonly { file: string; base: string }[] = [
  // #34 — tooling network table
  { file: "lib/web3/sepolia-addresses.ts", base: "https://ethereum-sepolia-rpc.publicnode.com" },
  { file: "scripts/assert-on-chain-bytecode.ts", base: "https://ethereum-sepolia-rpc.publicnode.com" },
  { file: "scripts/assert-on-chain-bytecode.ts", base: "https://sepolia.base.org" },
  { file: "scripts/assert-svm-upgrade-authority.ts", base: "https://api.devnet.solana.com" },
  { file: "scripts/lib/deployer-viem.ts", base: "https://ethereum-sepolia-rpc.publicnode.com" },
  { file: "scripts/lib/deployer-viem.ts", base: "https://sepolia.base.org" },
  { file: "scripts/lib/on-chain-bytecode-identity.ts", base: "https://ethereum-sepolia-rpc.publicnode.com" },
  { file: "scripts/lib/on-chain-bytecode-identity.ts", base: "https://sepolia.base.org" },
  { file: "scripts/svm-devnet-product-send.ts", base: "https://explorer.solana.com" },
  { file: "scripts/svm-devnet-y4-prove.ts", base: "https://sepolia.base.org" },
  { file: "scripts/verify.ts", base: BASE_SEPOLIA_STACK.explorerBaseUrl },
  { file: "scripts/verify.ts", base: "https://sepolia.etherscan.io" },
];

export function providerById(id: string): ProviderEntry | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

function baseMatches(base: string, url: string): boolean {
  if (!url.startsWith(base)) return false;
  const next = url.charAt(base.length);
  return next === "" || next === "/" || next === "?" || next === "#";
}

/** Entry whose base is the longest prefix of `url`, or undefined. */
export function matchProviderBase(url: string): ProviderEntry | undefined {
  let best: ProviderEntry | undefined;
  for (const entry of PROVIDERS) {
    if (entry.base == null || !baseMatches(entry.base, url)) continue;
    if (best == null || entry.base.length > (best.base?.length ?? 0)) {
      best = entry;
    }
  }
  return best;
}

/** Files allowed to hold an entry's base without debt. */
export function providerOwnerFiles(entry: ProviderEntry): readonly string[] {
  return [entry.ownerModule, ...(entry.ownerFiles ?? [])];
}
