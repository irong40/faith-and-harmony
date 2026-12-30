// Test support: index.ts reads its settings when it loads. Fake values for the test process only.
Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
Deno.env.set("RESEND_API_KEY", "re_test_fake");
