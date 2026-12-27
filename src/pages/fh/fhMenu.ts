// Faith and Harmony contracts desk: base path, menu and unreleased paths. Kept in
// a small module with no React imports, so App.tsx can read it without pulling
// the FHLayout shell into the entry chunk.
export const FH_BASE = "/fh/contracts";

// Production release 1 (read-only desk): only the two screens that read real
// bd_opportunities rows are in the menu. Board, Calendar, Correspondence,
// Directory, Past work and the opportunity detail page still show SYNTHETIC
// records, so they stay out of the menu and their routes send the user back to
// the Inbox until 2026-12-26-adam-fh-desk-actions connects each one to real
// records (phase2-readonly-desk-results.md, step 5).
export const FH_MENU = [
  { to: FH_BASE, label: "Inbox", end: true },
  { to: `${FH_BASE}/bids`, label: "All open bids" },
] as const;

// Named paths under /fh/contracts that are not released yet. fhRoutes.tsx
// redirects each to the Inbox, and every other contracts/<id> path too.
export const FH_UNRELEASED_PATHS = ["board", "calendar", "correspondence", "directory", "search"] as const;
