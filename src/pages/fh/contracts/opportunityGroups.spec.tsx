// Phase 2 rows of test-plan.md for the read-only desk: DD-1 to DD-5, DD-14, DL-1 to DL-6, RL-8, NP-2, NP-3.
import { describe, expect, it, vi } from "vitest";
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
const auth = vi.hoisted(() => ({ current: { user: { id: "u1" }, isAdmin: false, isPilot: false, pilotProfile: null, loading: false } as Record<string, unknown> }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.current }));
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import ProtectedRoute from "@/components/ProtectedRoute";
import type { SyntheticOpportunity } from "./fixtures";
import { READ_ONLY_BANNER } from "./realBids";
import {
  businessDaysUntil,
  currentRows,
  deadlineBand,
  deadlineLabel,
  etDeadline,
  federalHolidays,
  groupOpportunities,
  linkKey,
  normSolicitation,
} from "./opportunityGroups";
import { rankByDeadline } from "./ContractsViews";

const row = (n: number, over: Partial<SyntheticOpportunity> = {}): SyntheticOpportunity => ({
  id: `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`,
  notice_id: `notice-${n}`,
  source: "sam.gov",
  solicitation_number: null,
  title: `Row ${n} unrelated title ${n}`,
  agency: `AGENCY ${n}`,
  sub_agency: null,
  description: null,
  naics_code: null,
  psc_code: null,
  set_aside: null,
  estimated_value: null,
  response_deadline: null,
  posted_date: null,
  place_city: null,
  place_state: null,
  ui_link: null,
  screen: null,
  decision: "NEEDS_REVIEW",
  rationale: null,
  outcome: "pending",
  submitted_at: null,
  fh_number: null,
  ...over,
});

describe("DD: opportunity keys K1-K5", () => {
  it("DD-1: 'W912-26-Q-0001' and 'w912 26 q 0001', same top-level agency, other notice: one K2 group, 2 versions, newer is current", () => {
    const a = row(1, { solicitation_number: "W912-26-Q-0001", agency: "DEPT OF DEFENSE.DEPT OF THE ARMY", posted_date: "2026-12-01" });
    const b = row(2, { solicitation_number: "w912 26 q 0001", agency: "DEPT OF DEFENSE.ARMY CORPS", posted_date: "2026-12-10" });
    expect(normSolicitation(a.solicitation_number)).toBe(normSolicitation(b.solicitation_number));
    const g = groupOpportunities([a, b]);
    expect(g.members.size).toBe(1);
    expect(g.groupOf.get(a.id)).toBe(b.id); // the newer notice is current
    expect(g.members.get(b.id)!.map((r) => r.id)).toEqual([b.id, a.id]);
    expect(currentRows([a, b], g).map((r) => r.id)).toEqual([b.id]);
    expect(g.possibleDuplicate.size).toBe(0);
  });

  it("DD-2: same solicitation number, different agency: two groups, no merge, no flag", () => {
    const a = row(1, { solicitation_number: "ABC-1", agency: "DEPT OF DEFENSE" });
    const b = row(2, { solicitation_number: "ABC-1", agency: "DEPT OF VETERANS AFFAIRS" });
    const g = groupOpportunities([a, b]);
    expect(g.members.size).toBe(2);
    expect(g.possibleDuplicate.size).toBe(0);
  });

  it("DD-3: same buyer number from eVA and OpenGov: grouped on exact agency match, else 'possible duplicate' and never merged", () => {
    const eva = row(1, { source: "eva", solicitation_number: "RFQ-77", agency: "CITY OF NORFOLK", sub_agency: "Purchasing" });
    const og = row(2, { source: "opengov" as SyntheticOpportunity["source"], solicitation_number: "RFQ 77", agency: "CITY OF NORFOLK", sub_agency: "Purchasing" });
    const exact = groupOpportunities([eva, og]);
    expect(exact.members.size).toBe(1);
    expect(exact.possibleDuplicate.size).toBe(0);
    const ogOther = { ...og, sub_agency: "Public Works" };
    const loose = groupOpportunities([eva, ogOther]);
    expect(loose.members.size).toBe(2);
    expect([...loose.possibleDuplicate].sort()).toEqual([eva.id, og.id].sort());
  });

  it("DD-4: SAM /opp/<id>/view and /workspace/contract/opp/<id>/view with the same id are the same notice", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(linkKey(`https://sam.gov/opp/${id}/view`)).toBe(linkKey(`https://sam.gov/workspace/contract/opp/${id}/view`));
    expect(linkKey(`https://sam.gov/opp/${id}/view`)).not.toBe(linkKey("https://sam.gov/opp/ffff/view"));
    const a = row(1, { ui_link: `https://sam.gov/opp/${id}/view` });
    const b = row(2, { ui_link: `https://sam.gov/workspace/contract/opp/${id}/view` });
    expect(groupOpportunities([a, b]).members.size).toBe(1);
    // eVA rounds of one lot form one group
    expect(linkKey("https://mvendor.cgieva.com/Vendor/public/IVDetails.jsp?rfp_id_lot=1234&rfp_id_round=2")).toBe(
      linkKey("https://mvendor.cgieva.com/Vendor/public/IVDetails.jsp?rfp_id_lot=1234&rfp_id_round=1"),
    );
  });

  it("DD-5: no solicitation number and a near-identical title, agency and deadline: 'possible duplicate' only, both stay separate", () => {
    const a = row(1, { title: "Tactical radio kits, 40 each", agency: "DEPT OF DEFENSE", response_deadline: "2027-01-15T19:00:00Z" });
    const b = row(2, { title: "Tactical radio kits 40 each", agency: "DEPT OF DEFENSE", response_deadline: "2027-01-15T21:00:00Z", solicitation_number: "R-1" });
    const far = row(3, { title: "Tactical radio kits, 40 each", agency: "DEPT OF DEFENSE", response_deadline: "2027-02-15T19:00:00Z" });
    const g = groupOpportunities([a, b, far]);
    expect(g.members.size).toBe(3);
    expect([...g.possibleDuplicate].sort()).toEqual([a.id, b.id].sort());
  });
});

describe("DL: deadlines in America/New_York business days", () => {
  const now = new Date("2027-01-04T15:00:00Z"); // Monday

  it("DL-1: null deadline shows 'Deadline Unknown ⚑', ranks last, never 'now' or 'no deadline'", () => {
    expect(deadlineLabel(null)).toBe("Deadline Unknown ⚑");
    expect(deadlineBand(null, now)).toBe("unknown");
    const ranked = rankByDeadline([row(1), row(2, { response_deadline: "2027-01-20T21:00:00Z" })]);
    expect(ranked[ranked.length - 1].response_deadline).toBeNull();
    expect(deadlineLabel(null)).not.toMatch(/\bnow\b|no deadline/i);
  });

  it("DL-2: 2 and 8 business days out in one tier: 2-day row first, urgent band is 3 business days or fewer", () => {
    const two = row(1, { response_deadline: "2027-01-06T21:00:00Z" }); // Wed
    const eight = row(2, { response_deadline: "2027-01-14T21:00:00Z" }); // Thu next week
    expect(businessDaysUntil(two.response_deadline, now)).toBe(2);
    expect(businessDaysUntil(eight.response_deadline, now)).toBe(8);
    expect(rankByDeadline([eight, two])[0].id).toBe(two.id);
    expect(deadlineBand(two.response_deadline, now)).toBe("urgent");
    expect(deadlineBand("2027-01-07T21:00:00Z", now)).toBe("urgent"); // 3
    expect(deadlineBand("2027-01-08T21:00:00Z", now)).toBe("normal"); // 4
    expect(deadlineBand(eight.response_deadline, now)).toBe("normal");
  });

  it("DL-3 is OUT OF RELEASE: the loader drops the notice zone (B-21), so no notice-zone time is shown", () => {
    const label = deadlineLabel("2027-01-08T21:00:00Z");
    expect(label).not.toMatch(/America\/Denver|14:00/);
    expect(label).toMatch(/notice zone: Unknown/);
  });

  it("DL-4: no notice zone stored: ET time and 'notice zone: Unknown'", () => {
    expect(deadlineLabel("2027-01-08T21:00:00Z")).toBe("2027-01-08 16:00 EST · notice zone: Unknown · verify on the notice");
    // 02:00 UTC is still the evening before in ET: the date and the business-day count follow ET, not UTC.
    expect(deadlineLabel("2027-01-07T02:00:00Z")).toBe("2027-01-06 21:00 EST · notice zone: Unknown · verify on the notice");
    expect(businessDaysUntil("2027-01-07T02:00:00Z", new Date("2027-01-04T15:00:00Z"))).toBe(2);
  });

  it("DL-5: business days skip the weekend and the 2027-01-18 federal holiday", () => {
    expect(federalHolidays(2027).has("2027-01-18")).toBe(true);
    const fri = new Date("2027-01-15T15:00:00Z");
    expect(businessDaysUntil("2027-01-19T21:00:00Z", fri)).toBe(1); // Sat, Sun, Mon holiday skipped; Tue counts
    expect(businessDaysUntil("2027-01-18T21:00:00Z", fri)).toBe(0);
    expect([...federalHolidays(2027)]).toEqual(
      expect.arrayContaining(["2027-01-01", "2027-02-15", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-10-11", "2027-11-11", "2027-11-25", "2027-12-24", "2027-12-31"]),
    );
  });

  it("DL-6: across the 2027-03-14 DST change, ET shows EST before and EDT after", () => {
    expect(etDeadline("2027-03-13T17:00:00Z")).toBe("2027-03-13 12:00 EST");
    expect(etDeadline("2027-03-15T16:00:00Z")).toBe("2027-03-15 12:00 EDT");
  });
});

// Source files of the desk (spec files excluded).
function deskSources(dir = join(process.cwd(), "src/pages/fh")): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return deskSources(p);
    return /\.(ts|tsx)$/.test(f) && !/\.spec\./.test(f) ? [p] : [];
  });
}

describe("DD-14, NP-2, NP-3, RL-8", () => {
  it("DD-14 (code half): only realBids.ts touches the database, and it has no insert, update, upsert, delete or rpc", () => {
    const files = deskSources();
    expect(files.length).toBeGreaterThan(5);
    const db = files.filter((f) => /\.from\(\s*["'`]|integrations\/supabase/.test(readFileSync(f, "utf8")));
    expect(db.map((f) => f.replace(/\\/g, "/").split("/").pop())).toEqual(["realBids.ts"]);
    expect(readFileSync(db[0], "utf8")).not.toMatch(/\.(insert|update|upsert|delete|rpc)\s*\(/);
  });

  it("NP-2: no desk source or screen text claims live, production, deployed or ready to ship as a status", () => {
    for (const f of deskSources()) {
      const text = readFileSync(f, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)) // comments are not screen text
        .join("\n")
        .replace(/aria-live="[a-z]+"/g, ""); // an ARIA attribute, not a status claim
      expect(text, f).not.toMatch(/\b(in production|production|deployed|ready to ship)\b/i);
      expect(text, f).not.toMatch(/(["'`])[^"'`\n]*\blive\b[^"'`\n]*\1/i); // string literals
      expect(text, f).not.toMatch(/>[^<{}\n]*\blive\b[^<{}\n]*</i); // JSX text
    }
  });

  it("NP-3: the real-row banner says read-only preview and never live or production", () => {
    expect(READ_ONLY_BANNER).toBe("Read-only preview of real CRM rows. No action is enabled.");
    expect(READ_ONLY_BANNER).not.toMatch(/live|production/i);
  });

  it("RL-8: a non-admin session is turned away from the F&H desk; App.tsx guards /fh with requireAdmin", () => {
    const app = readFileSync(join(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toMatch(/path="\/fh"\s*element=\{\s*<ProtectedRoute requireAdmin>\s*<FHLayout \/>/);
    const tree = (
      <MemoryRouter initialEntries={["/fh/contracts"]}>
        <Routes>
          <Route path="/" element={<p>home page</p>} />
          <Route path="/fh/contracts" element={<ProtectedRoute requireAdmin><p>desk page</p></ProtectedRoute>} />
        </Routes>
      </MemoryRouter>
    );
    const { unmount } = render(tree);
    expect(screen.queryByText("desk page")).toBeNull();
    expect(screen.getByText("home page")).toBeTruthy();
    unmount();
    auth.current = { ...auth.current, isAdmin: true };
    render(tree);
    expect(screen.getByText("desk page")).toBeTruthy(); // positive control: an admin gets in
  });
});
