// Process Drip entry point. All behaviour lives in handler.ts; this file only
// wires the real database, Resend and the caller check. See handler.ts for the rules.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { Resend } from 'npm:resend@2.0.0';
import { makeDripAuthorizer, parseSecretKeys } from './guards.ts';
import { handleDrip } from './handler.ts';
import type { DripDeps } from './handler.ts';

function realDeps(): DripDeps {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const legacyKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || undefined;
  const secretKeys = parseSecretKeys(Deno.env.get('SUPABASE_SECRET_KEYS'));
  // The database client uses the legacy service key while it exists, and the first
  // registered secret key once it is gone (Supabase is retiring the legacy keys).
  const dbKey = legacyKey ?? secretKeys[0];
  if (!dbKey) throw new Error('no service-level key in the environment');
  const resendApiKey = Deno.env.get('RESEND_API_KEY');
  const resend = resendApiKey ? new Resend(resendApiKey) : null;
  return {
    db: createClient(supabaseUrl, dbKey),
    authorize: makeDripAuthorizer({ serviceKey: legacyKey, secretKeys }),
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
