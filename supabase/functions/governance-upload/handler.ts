// Uploader for the governance Document Library. verify_jwt is off; access is gated
// by a shared secret in the x-gov-secret header. The secret lives in the function
// environment variable GOVERNANCE_UPLOAD_SECRET. If it is unset or empty the function
// refuses every request, so a missing variable can never leave the door open.
// The only sender today is scripts/publish-finance-docs.mjs, which reads the same
// variable name from its environment or .env.
//
// ROLLS FORWARD ONLY. The old version had a fixed guard value written in its source. That value
// was shown in a terminal and is treated as exposed, so it must never be live again. There is no
// saved copy to roll back to, on purpose. If this function misbehaves, fix it forward, or leave
// it refusing (503 or 403): uploads stop, nothing else is harmed.
import { corsHeaders, json } from "../_shared/mail.ts";

export interface GovernanceDeps {
  /** GOVERNANCE_UPLOAD_SECRET */
  secret: string | undefined;
  supabaseUrl: string;
  serviceKey: string;
  fetcher: typeof fetch;
}

export const MAX_PDF_BYTES = 15 * 1024 * 1024;

function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Storage paths: letters, digits, dot, dash, underscore and single slashes; never "..". */
export function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length <= 200 &&
    /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) && !path.split("/").some((p) => p === "." || p === "..") &&
    path.toLowerCase().endsWith(".pdf");
}

export async function handleGovernanceUpload(req: Request, deps: GovernanceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (!deps.secret) {
    // Not configured: refuse, and say so in the log without any value.
    console.error("governance-upload: GOVERNANCE_UPLOAD_SECRET is not set");
    return json(503, { error: "not configured" });
  }
  if (!same(req.headers.get("x-gov-secret") ?? "", deps.secret)) return new Response("Forbidden", { status: 403 });

  let body: any; // deno-lint-ignore no-explicit-any
  try { body = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const { path, contentBase64, title, month: _month, fiscal_year, quarter } = body ?? {};
  if (!path || !contentBase64) return new Response("Missing path/contentBase64", { status: 400 });
  if (!validPath(path)) return new Response("Bad path", { status: 400 });
  if (typeof contentBase64 !== "string" || contentBase64.length > Math.ceil(MAX_PDF_BYTES * 4 / 3) + 8) {
    return new Response("Bad or too large content", { status: 400 });
  }

  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(contentBase64), (c) => c.charCodeAt(0));
  } catch {
    return new Response("Bad content", { status: 400 });
  }

  const up = await deps.fetcher(`${deps.supabaseUrl}/storage/v1/object/governance/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${deps.serviceKey}`, apikey: deps.serviceKey, "Content-Type": "application/pdf", "x-upsert": "true" },
    body: bytes,
  });
  if (!up.ok) return new Response(`upload failed: ${up.status}`, { status: 500 });

  const docUrl = `governance/${path}`;
  const log = await deps.fetcher(`${deps.supabaseUrl}/rest/v1/governance_log`, {
    method: "POST",
    headers: { Authorization: `Bearer ${deps.serviceKey}`, apikey: deps.serviceKey, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ agent_name: "financial_analyst", event_type: "generation", summary: `Published ${String(title ?? path).slice(0, 200)}`, document_url: docUrl, quarter: quarter ?? null, fiscal_year: fiscal_year ?? null }),
  });

  return new Response(JSON.stringify({ ok: true, document_url: docUrl, logged: log.ok }), { headers: { "Content-Type": "application/json" } });
}
