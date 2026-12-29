// deno-lint-ignore-file no-explicit-any

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-parse-secret",
};

// Direct-Mission Equivalent — INTERNAL decision data only (never client-facing).
// Maps board mission scope -> closest drone_packages category price.
function directEquivalent(text: string): { pkg: string; price: number } {
  const t = (text || "").toLowerCase();
  if (/\b(hotel|commercial|business|retail|office|marketing|promotional|apartment|multifamily)\b/.test(t)) return { pkg: "Commercial Marketing", price: 850 };
  if (/\b(construction|job ?site|progress|development|build)\b/.test(t)) return { pkg: "Construction Progress", price: 450 };
  if (/\b(luxury|estate|mansion|waterfront|oceanfront)\b/.test(t)) return { pkg: "Luxury Listing", price: 750 };
  if (/\b(roof|solar|inspection|insurance|survey|mapping|thermal)\b/.test(t)) return { pkg: "Inspection/Survey (custom)", price: 0 };
  return { pkg: "Listing Pro", price: 450 }; // default residential RE
}

function grab(clean: string, label: string, next: string[]): string | null {
  const re = new RegExp(label + "\\s*\\n+([\\s\\S]*?)(?:\\n\\s*(?:" + next.join("|") + ")|$)", "i");
  const m = clean.match(re);
  return m ? m[1].trim() : null;
}

function parseZeitview(body: string) {
  const clean = (body || "").replace(/\r/g, "");
  const payoutRaw = grab(clean, "PAYOUT", ["LOCATION", "FLIGHT DATE", "SHOT LIST", "INSTRUCTIONS"]);
  const payout = payoutRaw ? parseFloat(payoutRaw.replace(/[^0-9.]/g, "")) || null : null;
  const location = grab(clean, "LOCATION", ["FLIGHT DATE", "SHOT LIST", "INSTRUCTIONS"]);
  const flightBlock = grab(clean, "FLIGHT DATE", ["SHOT LIST", "INSTRUCTIONS", "Please refer"]);
  const shot_list = grab(clean, "SHOT LIST", ["INSTRUCTIONS", "Please note", "See Mission"]);
  let instructions = grab(clean, "INSTRUCTIONS", ["See Mission Details", "Please note that you", "Zeitview Pilot App", "Download"]);
  if (instructions) instructions = instructions.replace(/<[^>]+>/g, " ").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();

  let address = null, city = null, state = null, zip = null;
  if (location) {
    const firstLine = location.split("\n")[0].trim();
    const parts = firstLine.split(",").map((s) => s.trim());
    address = parts[0] || null;
    city = parts[1] || null;
    if (parts[2]) {
      const m = parts[2].match(/([A-Z]{2})\s*(\d{5})?/);
      if (m) { state = m[1]; zip = m[2] || null; }
    }
  }

  let flight_date = null;
  let timeWindow = null;
  if (flightBlock) {
    const lines = flightBlock.split("\n").map((s) => s.trim()).filter(Boolean);
    const d = lines[0] ? new Date(lines[0]) : null;
    if (d && !isNaN(d.getTime())) flight_date = d.toISOString().slice(0, 10);
    timeWindow = lines.find((l) => /\d{1,2}:\d{2}\s*(AM|PM)/i.test(l)) || null;
  }
  return { payout, address, city, state, zip, flight_date, timeWindow, shot_list, instructions };
}

export interface ParseOfferDeps {
  /** MARKETPLACE_PARSE_SECRET. Unset or empty = every request is refused. */
  secret: string | undefined;
  db: () => any;
}

function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const MAX = { gmailId: 100, from: 320, subject: 500, body: 50_000 };

export async function handleParseOffer(req: Request, deps: ParseOfferDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    // Fail closed. This check used to run only when the secret existed, and it was not set,
    // so the function took offers from anyone who claimed a Zeitview or FlyGuys sender.
    if (!deps.secret) {
      return new Response(JSON.stringify({ error: "not configured" }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    if (!same(req.headers.get("x-parse-secret") ?? "", deps.secret)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    const { gmail_id, from, subject, body } = await req.json();
    if (!gmail_id) return new Response(JSON.stringify({ error: "gmail_id required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    const tooLong = (typeof gmail_id !== "string" || gmail_id.length > MAX.gmailId) ||
      (from != null && (typeof from !== "string" || from.length > MAX.from)) ||
      (subject != null && (typeof subject !== "string" || subject.length > MAX.subject)) ||
      (body != null && (typeof body !== "string" || body.length > MAX.body));
    if (tooLong) return new Response(JSON.stringify({ error: "field too long or not text" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    const sender = (from || "").toLowerCase();
    const subj = (subject || "").toLowerCase();
    const isZeitview = /dronebase\.com|zeitview\.com/.test(sender);
    const isFlyguys = /flyguys\.com/.test(sender);
    if (!isZeitview && !isFlyguys) return new Response(JSON.stringify({ skipped: "not a marketplace sender" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    // Only NEW offers: Zeitview "Mission Request", FlyGuys "Request Pilot". Ignore confirmations/assignments.
    if (isZeitview && !subj.includes("mission request")) return new Response(JSON.stringify({ skipped: "zeitview non-offer email", subject }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    if (isFlyguys && !/request pilot|new mission/.test(subj)) return new Response(JSON.stringify({ skipped: "flyguys non-offer email", subject }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });

    const supabase = deps.db();

    // Dedup on gmail_id
    const { data: existing } = await supabase.from("zeitview_jobs").select("id, status").eq("gmail_id", gmail_id).maybeSingle();
    if (existing) return new Response(JSON.stringify({ skipped: "already ingested", id: existing.id, status: existing.status }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });

    let row: Record<string, unknown> = { gmail_id, status: "offered" };

    if (isZeitview) {
      const p = parseZeitview(body || "");
      const de = directEquivalent([subject, p.shot_list, p.instructions, p.address, p.city].join(" "));
      row = {
        ...row,
        source: "zeitview",
        partner_name: "Zeitview",
        payout: p.payout,
        address: p.address,
        city: p.city,
        state: p.state,
        zip: p.zip,
        flight_date: p.flight_date,
        shot_list: p.shot_list,
        instructions: p.instructions,
        direct_equiv_price: de.price,
        direct_equiv_package: de.pkg,
        notes: p.timeWindow ? `Flight window: ${p.timeWindow}` : null,
      };
    } else {
      // FlyGuys: email carries no detail — flag-only, details live in their portal.
      row = {
        ...row,
        source: "flyguys",
        partner_name: "FlyGuys",
        instructions: "Details in FlyGuys portal — review at https://pilots.flyguys.com (Mission Finder tab).",
        notes: subject || null,
      };
    }

    const { data: inserted, error } = await supabase.from("zeitview_jobs").insert(row).select("id, source, payout, city, state, flight_date, direct_equiv_price, direct_equiv_package, status").single();
    if (error) return new Response(JSON.stringify({ error: "insert failed" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ created: inserted }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e) {
    console.error("parse-marketplace-offer error:", e instanceof Error ? e.name : "unknown");
    return new Response(JSON.stringify({ error: "failed" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
}
