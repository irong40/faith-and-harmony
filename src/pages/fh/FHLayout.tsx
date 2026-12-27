import { Link, NavLink, Outlet } from "react-router-dom";
import { cn } from "@/lib/utils";
import { COMPANY } from "@/lib/companyFacts";

// Faith and Harmony LLC area. Its own shell and menu, separate from the Sentinel
// admin shell (Missions, Clients, Quotes). FH records never appear in Sentinel
// pages and Sentinel records never appear here. Company facts come from
// cowork-context/business-facts.md.
export const FH_PURPLE = "#2B0A3D";
export const FH_GOLD = "#DFAE62";
export const FH_BASE = "/fh/contracts";

// Production release 1 (read-only desk): only the two screens that read real
// bd_opportunities rows are in the menu. Board, Calendar, Correspondence,
// Directory and Past work still show SYNTHETIC records, so they stay out of the
// menu and their routes send the user back to the Inbox until
// 2026-12-26-adam-fh-desk-actions connects each one to real records
// (phase2-readonly-desk-results.md, step 5).
export const FH_MENU = [
  { to: FH_BASE, label: "Inbox", end: true },
  { to: `${FH_BASE}/bids`, label: "All open bids" },
] as const;

// Paths under /fh/contracts that are not released yet. App.tsx redirects each
// to the Inbox.
export const FH_UNRELEASED_PATHS = ["board", "calendar", "correspondence", "directory", "search"] as const;

export default function FHLayout() {
  return (
    <div className="min-h-screen bg-background" data-testid="fh-area">
      <header style={{ backgroundColor: FH_PURPLE }} className="text-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0">
            <p className="text-lg font-semibold" style={{ color: FH_GOLD }}>
              {COMPANY.legalName}
            </p>
            <p className="text-xs text-white/80">
              Contracts · SBA-certified SDVOSB · UEI {COMPANY.uei} · CAGE {COMPANY.cage}
            </p>
            <p className="text-xs text-white/80" data-testid="fh-contact">
              <a href={COMPANY.phoneHref} className="underline-offset-2 hover:underline">{COMPANY.phoneDisplay}</a>
              {" · "}
              <a href={`mailto:${COMPANY.email}`} className="underline-offset-2 hover:underline">{COMPANY.email}</a>
            </p>
          </div>
          <Link to="/admin" className="text-xs text-white/80 underline-offset-2 hover:underline">
            Sentinel admin
          </Link>
        </div>
        <nav aria-label="Faith and Harmony contracts" className="mx-auto max-w-7xl overflow-x-auto px-2 pb-2">
          <ul className="flex gap-1 whitespace-nowrap">
            {FH_MENU.map((m) => (
              <li key={m.to}>
                <NavLink
                  to={m.to}
                  end={"end" in m ? m.end : false}
                  className={({ isActive }) =>
                    cn("block rounded-md px-3 py-2 text-sm", isActive ? "font-semibold text-[#2B0A3D]" : "text-white/90 hover:bg-white/10")
                  }
                  style={({ isActive }) => (isActive ? { backgroundColor: FH_GOLD } : undefined)}
                >
                  {m.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main className="mx-auto max-w-7xl">
        <Outlet />
      </main>
    </div>
  );
}
