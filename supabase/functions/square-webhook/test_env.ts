// Test support: index.ts reads its settings when it loads. Fake values for the test process only.
Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
Deno.env.set("SQUARE_WEBHOOK_SIGNATURE_KEY", "whsec-test-key");
Deno.env.set("SQUARE_WEBHOOK_URL", "https://hooks.test/square-webhook");
Deno.env.set("WEBHOOK_MAIL_TIMEOUT_MS", "60");
