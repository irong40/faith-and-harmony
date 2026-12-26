// READ-ONLY PREVIEW of real public.bd_opportunities rows.
// This module only ever issues SELECT. It has no insert, update, upsert, delete or rpc.
// Row access is enforced by the table's RLS policy admins_all_bd_opportunities
// (has_role(auth.uid(), 'admin')); a non-admin session gets 0 rows.
// Correspondence is NOT read here: the desk's correspondence stays synthetic.
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { SyntheticOpportunity } from "./fixtures";

export const READ_ONLY_BANNER = "Read-only preview of real CRM rows. No action is enabled.";

/** Columns read. `raw` (the full feed payload) is deliberately not selected. */
export const REAL_COLUMNS =
  "id,notice_id,source,solicitation_number,title,agency,sub_agency,description,naics_code,psc_code,set_aside,estimated_value,response_deadline,posted_date,place_city,place_state,ui_link,screen,decision,rationale,outcome,submitted_at";

const PAGE = 1000; // PostgREST max rows per request

/** Open = outcome pending and the deadline is unknown or still ahead. */
export function openFilter(now: Date = new Date()): string {
  return `response_deadline.is.null,response_deadline.gt.${now.toISOString()}`;
}

type SelectOnlyClient = Pick<typeof supabase, "from">;

/** Every open bid, paged past the 1000-row cap. SELECT only. */
export async function fetchOpenBids(client: SelectOnlyClient = supabase, now: Date = new Date()): Promise<SyntheticOpportunity[]> {
  const out: SyntheticOpportunity[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client
      .from("bd_opportunities")
      .select(REAL_COLUMNS)
      .eq("outcome", "pending")
      .or(openFilter(now))
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as unknown as Omit<SyntheticOpportunity, "fh_number">[];
    // FH numbers are not in the live table yet (phase 0b is local only): show "FH number on accept".
    out.push(...rows.map((r) => ({ ...r, fh_number: null })));
    if (rows.length < PAGE) break;
  }
  return out;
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
