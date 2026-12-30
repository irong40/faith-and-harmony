// Test support: index.ts reads its settings when it loads, so a spec imports this first.
// These are fake values for the test process only.
Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
Deno.env.set("SUPABASE_ANON_KEY", "public-anon-key");
Deno.env.set("SQUARE_ACCESS_TOKEN", "square-test-token");
Deno.env.set("SQUARE_LOCATION_ID", "LOC");
Deno.env.set("SQUARE_ENVIRONMENT", "sandbox");
