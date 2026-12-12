"use server";

import {
  mapPonderAuctionRow,
  partitionActiveAuctions,
  type AuctionRow,
} from "@/lib/auction/map-ponder-auction";
import {
  admitCommerceBrowseSource,
  browseSourceChainIdQuery,
  type CommerceBrowseSourceCause,
} from "@/lib/commerce/browse-source";
import { consignmentToAuctionRaw } from "@/lib/commerce/auction-view";
import {
  parseConsignmentWireRows,
  type PonderConsignmentWireRow,
} from "@/lib/commerce/ponder-consignment";
import { buildConsignmentsListUrl, ponderFetch } from "@/lib/web3/ponder-fetch";

export type AuctionBrowseResult =
  | {
      ok: true;
      rows: AuctionRow[];
      total: number;
      page: number;
      totalPages: number;
      ponderError?: string;
    }
  | {
      ok: false;
      cause: CommerceBrowseSourceCause | "unresolved_namespace";
    };

type ConsignmentsResponse = {
  consignments?: PonderConsignmentWireRow[];
  total?: number;
  page?: number;
  limit?: number;
};

function ascendingUrl(
  page: number,
  limit: number,
  chainId?: number,
): URL {
  return buildConsignmentsListUrl({
    mode: "ascending",
    active: true,
    page,
    limit,
    ...(chainId !== undefined ? { chainId } : {}),
  });
}

/** Live ascending-lot total for homepage stats — no row mapping; always unscoped. */
export async function fetchActiveAuctionCount(): Promise<number> {
  try {
    const res = await ponderFetch("ascending-browse", ascendingUrl(1, 1).toString());
    if (!res.ok) return 0;

    const data = res.body as ConsignmentsResponse;
    const total = data.total;
    return typeof total === "number" && Number.isFinite(total) && total > 0
      ? Math.floor(total)
      : 0;
  } catch {
    return 0;
  }
}

export async function searchActiveAuctions(opts?: {
  page?: number;
  limit?: number;
  chainId?: number;
}): Promise<AuctionBrowseResult> {
  const page = opts?.page ?? 1;
  const limit = opts?.limit ?? 48;
  const admission = admitCommerceBrowseSource(opts?.chainId);
  if (admission.status === "refused") {
    return { ok: false, cause: admission.cause };
  }
  const chainId = browseSourceChainIdQuery(admission);

  try {
    const res = await ponderFetch(
      "ascending-browse",
      ascendingUrl(page, limit, chainId).toString(),
    );
    if (!res.ok) {
      return {
        ok: true,
        rows: [],
        total: 0,
        page,
        totalPages: 0,
        ponderError: "PONDER_UNAVAILABLE",
      };
    }

    const data = res.body as ConsignmentsResponse;
    const mapped = parseConsignmentWireRows(data.consignments).map((row) =>
      mapPonderAuctionRow(consignmentToAuctionRaw(row)),
    );
    const rows = partitionActiveAuctions(mapped);
    const total = data.total ?? rows.length;

    return {
      ok: true,
      rows,
      total,
      page: data.page ?? page,
      totalPages: Math.max(1, Math.ceil(total / (data.limit || limit))),
    };
  } catch {
    return {
      ok: true,
      rows: [],
      total: 0,
      page,
      totalPages: 0,
      ponderError: "PONDER_UNAVAILABLE",
    };
  }
}
