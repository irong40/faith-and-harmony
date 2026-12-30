// Process Drip entry point. All behaviour lives in handler.ts; this file only
// wires the real database, Resend and the caller check. See handler.ts for the rules.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { Resend } from 'npm:resend@2.0.0';
import { authAdminProbe, makeDripAuthorizer } from './guards.ts';
import { handleDrip } from './handler.ts';
import type { DripDeps } from './handler.ts';

function realDeps(): DripDeps {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const resendApiKey = Deno.env.get('RESEND_API_KEY');
  const resend = resendApiKey ? new Resend(resendApiKey) : null;
  // Optional extra trusted keys (comma separated), for a key form that differs from
  // SUPABASE_SERVICE_ROLE_KEY. Not set today; the Auth probe covers the sb_secret form.
  const extra = (Deno.env.get('DRIP_TRUSTED_KEYS') ?? '').split(',').map((k) => k.trim());
  return {
    db: createClient(supabaseUrl, serviceKey),
    authorize: makeDripAuthorizer({
      trustedKeys: [serviceKey, ...extra],
      probe: authAdminProbe(supabaseUrl),
    }),
    send: resend ? (mail) => resend.emails.send(mail) : null,
    now: () => new Date(),
    supabaseUrl,
  };
}

Deno.serve(async (req) => {
  // A missing environment must refuse the request, not crash before the caller check.
  let deps: DripDeps;
  try {
    deps = realDeps();
  } catch (_e) {
    return new Response(JSON.stringify({ error: 'process-drip is not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return handleDrip(req, deps);
});
