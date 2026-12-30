// A claim on one step of one payments row ("I am sending this mail"), so two runs never both do it.
// The claim is a timestamp column. A claim older than the lease belongs to a run that died and can be taken again,
// but only by one taker: the take is a compare-and-swap on the exact timestamp that was read.
// Finishing a step stamps `doneCol` (when the step has one); a refusal releases the claim so the next run can try.
// deno-lint-ignore-file no-explicit-any

/** A claim that was not finished within this long is taken to have died. */
export const CLAIM_LEASE_MS = 5 * 60_000;

export interface ClaimColumns {
  claimCol: string;
  /** The column stamped when the step is done. Omit for a step whose "done" lives elsewhere (the job's status). */
  doneCol?: string;
}

export async function claimMarker(db: any, id: string, cols: ClaimColumns, now = Date.now(), leaseMs = CLAIM_LEASE_MS): Promise<"claimed" | "done" | "busy"> {
  const sel = cols.doneCol ? `id, ${cols.claimCol}, ${cols.doneCol}` : `id, ${cols.claimCol}`;
  const { data: cur, error } = await db.from("payments").select(sel).eq("id", id).maybeSingle();
  if (error || !cur) throw new Error("could not read the claim state");
  if (cols.doneCol && cur[cols.doneCol]) return "done";
  const held = cur[cols.claimCol] ? now - Date.parse(cur[cols.claimCol]) : Infinity;
  if (held < leaseMs) return "busy";
  let q = db.from("payments").update({ [cols.claimCol]: new Date(now).toISOString() }).eq("id", id);
  if (cols.doneCol) q = q.is(cols.doneCol, null);
  q = cur[cols.claimCol] ? q.eq(cols.claimCol, cur[cols.claimCol]) : q.is(cols.claimCol, null);
  const { data, error: e2 } = await q.select("id");
  if (e2) throw new Error("could not take the claim");
  return Array.isArray(data) && data.length === 1 ? "claimed" : "busy";
}

async function saveOne(db: any, id: string, patch: Record<string, unknown>, attempts: number): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    const { data, error } = await db.from("payments").update(patch).eq("id", id).select("id");
    if (!error && Array.isArray(data) && data.length === 1) return true;
  }
  return false;
}

export const finishMarker = (db: any, id: string, doneCol: string) => saveOne(db, id, { [doneCol]: new Date(Date.now()).toISOString() }, 3);
export const releaseMarker = (db: any, id: string, claimCol: string) => saveOne(db, id, { [claimCol]: null }, 1);
