// READ-ONLY PREVIEW of real public.bd_opportunities rows.
// This module only ever issues SELECT. It has no insert, update, upsert, delete or rpc.
// Row access is enforced by the table's RLS policy admins_all_bd_opportunities
// (has_role(auth.uid(), 'admin')); a non-admin session gets 0 rows.
// Correspondence is NOT read here: the desk's correspondence stays synthetic.
import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import type { SyntheticOpportunity } from "./fixtures";

export const READ_ONLY_BANNER = "Read-only preview of real CRM rows. No action is enabled.";

/** Columns read. `raw` (the full feed payload) is deliberately not selected. */
export const REAL_COLUMNS =
  "id,notice_id,source,solicitation_number,title,agency,sub_agency,description,naics_code,psc_code,set_aside,estimated_value,response_deadline,posted_date,place_city,place_state,ui_link,screen,decision,rationale,outcome,submitted_at" as const;

/**
 * The one table this module reads, typed narrowly. bd_opportunities is not in the generated
 * src/integrations/supabase/types.ts, so this declares only the columns in REAL_COLUMNS
 * (types from live information_schema, 2026-12-26) plus `raw`, which is filtered on, never selected.
 */
type BdOpportunityRow = {
  id: string;
  notice_id: string;
  source: SyntheticOpportunity["source"];
  solicitation_number: string | null;
  title: string;
  agency: string | null;
  sub_agency: string | null;
  description: string | null;
  naics_code: string | null;
  psc_code: string | null;
  set_aside: string | null;
  estimated_value: number | null;
  response_deadline: string | null;
  posted_date: string | null;
  place_city: string | null;
  place_state: string | null;
  ui_link: string | null;
  screen: string | null;
  decision: string | null;
  rationale: string | null;
  outcome: SyntheticOpportunity["outcome"];
  submitted_at: string | null;
  raw: unknown;
};
type BdDatabase = {
  public: {
    Tables: { bd_opportunities: { Row: BdOpportunityRow; Insert: never; Update: never; Relationships: [] } };
    Views: Record<never, never>;
    Functions: Record<never, never>;
    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
};
export type BdClient = Pick<SupabaseClient<BdDatabase>, "from">;

export const PAGE = 1000; // PostgREST max rows per request

/** Open = outcome pending and the deadline is unknown or still ahead. */
export function openFilter(now: Date = new Date()): string {
  return `response_deadline.is.null,response_deadline.gt.${now.toISOString()}`;
}

/**
 * bd-lifecycle.md 3.1 and 3.5: Award Notice and Justification rows are never open jobs; they are
 * excluded by notice type before any other filter. Rows with no type stay ("type Unknown").
 */
export const EXCLUDED_NOTICE_TYPES = ["Award Notice", "Justification"] as const;
export function noticeTypeFilter(): string {
  return `raw->>type.is.null,raw->>type.not.in.(${EXCLUDED_NOTICE_TYPES.map((t) => `"${t}"`).join(",")})`;
}

/**
 * Every open bid, read past the 1000-row cap with keyset paging (id > last id), so a feed insert
 * or a row leaving the filter between page requests cannot shift a page and skip or repeat a row.
 * Rows are also de-duplicated by id. SELECT only.
 */
export async function fetchOpenBids(
  client: BdClient = supabase as unknown as BdClient, // the app client is untyped for this table; see BdDatabase
  now: Date = new Date(),
): Promise<SyntheticOpportunity[]> {
  const byId = new Map<string, SyntheticOpportunity>();
  let lastId: string | null = null;
  for (;;) {
    let q = client
      .from("bd_opportunities")
      .select(REAL_COLUMNS)
      .eq("outcome", "pending")
      .or(openFilter(now))
      .or(noticeTypeFilter());
    if (lastId != null) q = q.gt("id", lastId);
    const { data, error } = await q.order("id", { ascending: true }).limit(PAGE);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    // FH numbers are not in the live table yet (phase 0b is local only): show "FH number on accept".
    for (const r of rows) byId.set(r.id, { ...r, fh_number: null });
    if (rows.length < PAGE) break;
    lastId = rows[rows.length - 1].id;
  }
  return [...byId.values()];
}

export interface OpenBidsState {
  rows: SyntheticOpportunity[];
  loading: boolean;
  error: string | null;
}

export function useOpenBids(): OpenBidsState {
  const [state, setState] = useState<OpenBidsState>({ rows: [], loading: true, error: null });
  useEffect(() => {
    let live = true;
    fetchOpenBids()
      .then((rows) => live && setState({ rows, loading: false, error: null }))
      .catch((e: Error) => live && setState({ rows: [], loading: false, error: e.message }));
    return () => {
      live = false;
    };
  }, []);
  return state;
}
