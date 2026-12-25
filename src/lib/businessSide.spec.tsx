import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  FH_CONTRACTS_DIRS,
  FH_ONLY_DATA_NAMES,
  FH_ONLY_TEMPLATE_CODES,
  FH_SERVICE_CODES,
  isSentinelService,
  isSentinelTemplate,
  sentinelServiceOptions,
  sentinelTemplates,
} from "./businessSide";

// ---------------------------------------------------------------------------
// CRM non-Sentinel cleanup, part 3 (Adam decision 2026-12-24 #0): bids,
// non-drone services and the store and lodge templates stay off the Sentinel
// pages. The rows are not deleted; these tests pin the page-level filters.
// ---------------------------------------------------------------------------

// The live rows, as read from Supabase qjpujskwqaehxnqypxzu on 2026-12-25.
const LIVE_SERVICES = [
  { id: "6d2f5dd2", code: "AERIAL", name: "Aerial Photography & Inspections" },
  { id: "7943967d", code: "AI_VIDEO", name: "AI Video Creation & Content Automation" },
  { id: "75792438", code: "BLACK_HISTORY", name: "Black History Storytelling Packages" },
  { id: "22fe687a", code: "CHURCH_TECH", name: "Church Tech & Gospel Saxophone Programs" },
  { id: "9f385545", code: "CYBERSECURITY", name: "Cybersecurity AI Tools (Sentinel AI)" },
  { id: "eeb4aeda", code: "FINANCIAL", name: "Financial Freedom & Land Ownership Coaching" },
  { id: "2527ccb6", code: "MASONIC", name: "Masonic & OES Digital Projects" },
  { id: "6afa3241", code: "VENDOR_ASSISTANT", name: "Vendor Assistant Systems for Events" },
  { id: "f3ecb704", code: "WEBSITE", name: "Website Hosting & Development" },
];

const tpl = (code: string, name: string, category: string) => ({
  id: code,
  code,
  name,
  description: `${name} template`,
  category,
  output_format: "pdf",
  schema: {},
  is_system: true,
});

const LIVE_TEMPLATES = [
  tpl("coa", "Certificate of Analysis", "compliance"),
  tpl("data-export", "Data Export", "utility"),
  tpl("drone-proposal", "Drone Proposal", "sales"),
  tpl("inventory-export", "Inventory Export", "inventory"),
  tpl("invoice", "Invoice", "financial"),
  tpl("member-report", "Member Report", "organization"),
  tpl("order-summary", "Order Summary", "financial"),
  tpl("photo-manifest", "Photo Manifest", "drone"),
  tpl("quarterly-report", "Quarterly District Report", "organization"),
];

describe("business side rules", () => {
  it("keeps only aerial photography as a Sentinel service and moves the 8 others to F&H", () => {
    expect(LIVE_SERVICES.filter((s) => isSentinelService(s.code)).map((s) => s.code)).toEqual(["AERIAL"]);
    expect(FH_SERVICE_CODES).toHaveLength(8);
    for (const code of FH_SERVICE_CODES) expect(isSentinelService(code)).toBe(false);
    expect(isSentinelService(null)).toBe(false);
  });

  it("keeps an existing request's non-drone service so editing it does not blank the field", () => {
    expect(sentinelServiceOptions(LIVE_SERVICES).map((s) => s.code)).toEqual(["AERIAL"]);
    expect(sentinelServiceOptions(LIVE_SERVICES, "2527ccb6").map((s) => s.code)).toEqual(["AERIAL", "MASONIC"]);
  });

  it("takes exactly the 5 store and lodge templates off the Sentinel list", () => {
    expect(FH_ONLY_TEMPLATE_CODES).toHaveLength(5);
    expect(sentinelTemplates(LIVE_TEMPLATES).map((t) => t.code)).toEqual([
      "data-export",
      "drone-proposal",
      "invoice",
      "photo-manifest",
    ]);
    expect(isSentinelTemplate(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Bids: no Sentinel page, menu or total may read bd_opportunities or
// bd_stats(). Only the F&H Contracts desk folder may.
// ---------------------------------------------------------------------------
const SRC = join(__dirname, "..");
const REPO = join(SRC, "..");
const GENERATED = new Set(["src/integrations/supabase/types.ts", "src/integrations/supabase/untyped.ts"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

describe("bids stay off the Sentinel side", () => {
  it("no source file outside the F&H Contracts desk reads a bid table or function", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(REPO, file).split(sep).join("/");
      if (GENERATED.has(rel) || rel === "src/lib/businessSide.ts") continue;
      if (FH_CONTRACTS_DIRS.some((d) => rel.startsWith(d))) continue;
      const text = readFileSync(file, "utf8");
      for (const name of FH_ONLY_DATA_NAMES) if (text.includes(name)) offenders.push(`${rel}: ${name}`);
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The two Sentinel pages, rendered.
// ---------------------------------------------------------------------------
const servicesQuery = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn(() => servicesQuery()),
    })),
  },
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const templatesHook = vi.fn();
vi.mock("@/hooks/useDocumentGenerator", () => ({
  useDocumentTemplates: (...args: unknown[]) => templatesHook(...args),
  useDocumentHistory: () => ({ data: [], isLoading: false }),
  useGenerateDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTemplateSchema: () => ({ data: null, isLoading: false }),
}));

import Documents from "@/pages/admin/Documents";
import ServiceRequestForm from "@/pages/admin/components/ServiceRequestForm";

describe("Sentinel Documents page", () => {
  beforeEach(() => templatesHook.mockReturnValue({ data: LIVE_TEMPLATES, isLoading: false }));

  it("lists the drone and shared templates and none of the store or lodge ones", () => {
    render(<Documents />);
    for (const name of ["Photo Manifest", "Drone Proposal", "Invoice", "Data Export"]) {
      expect(screen.getByText(name)).toBeTruthy();
    }
    for (const name of [
      "Certificate of Analysis",
      "Order Summary",
      "Inventory Export",
      "Member Report",
      "Quarterly District Report",
    ]) {
      expect(screen.queryByText(name)).toBeNull();
    }
  });
});

describe("Sentinel service request form", () => {
  beforeEach(() => servicesQuery.mockResolvedValue({ data: LIVE_SERVICES, error: null }));

  it("offers aerial photography and none of the 8 non-drone services", async () => {
    const { container } = render(<ServiceRequestForm onSuccess={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(servicesQuery).toHaveBeenCalled());
    await waitFor(() => {
      const options = [...container.querySelectorAll("select option")].map((o) => o.textContent);
      expect(options).toContain("Aerial Photography & Inspections");
    });
    const options = [...container.querySelectorAll("select option")].map((o) => o.textContent);
    for (const s of LIVE_SERVICES.filter((x) => x.code !== "AERIAL")) expect(options).not.toContain(s.name);
  });
});
