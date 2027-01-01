// Which side of the company a CRM record belongs to: Sentinel Aerial
// Inspections (the drone service line) or Faith and Harmony LLC (everything
// else). Adam's decision 2026-12-24 #0, "Yes to both": bids, non-drone
// services and the store and lodge document templates come off the Sentinel
// pages. Nothing is deleted; the rows stay in the database and the F&H side
// reads them.
//
// The rules below key on fields the tables already have (services.code,
// document_templates.code), so no column or migration is needed and the daily
// bid loads keep writing to bd_opportunities unchanged.

/** services.code values that belong on the Sentinel side. Aerial photography stays. */
export const SENTINEL_SERVICE_CODES: readonly string[] = ["AERIAL"];

/** The 8 non-drone services, moved to the Faith and Harmony side. */
export const FH_SERVICE_CODES: readonly string[] = [
  "AI_VIDEO",
  "BLACK_HISTORY",
  "CHURCH_TECH",
  "CYBERSECURITY",
  "FINANCIAL",
  "MASONIC",
  "VENDOR_ASSISTANT",
  "WEBSITE",
];

/** document_templates.code values for the store and lodge templates (F&H side only). */
export const FH_ONLY_TEMPLATE_CODES: readonly string[] = [
  "coa",
  "order-summary",
  "inventory-export",
  "member-report",
  "quarterly-report",
];

/**
 * Tables that hold only Faith and Harmony records. Sentinel pages must never
 * read them. bd_opportunities holds every bid (all F&H contracting work);
 * bd_stats() summarises it.
 */
export const FH_ONLY_DATA_NAMES: readonly string[] = ["bd_opportunities", "bd_stats"];

/** Source folders that make up the F&H Contracts desk, the one place bids show. */
export const FH_CONTRACTS_DIRS: readonly string[] = [
  "src/pages/fh/contracts/",
  "src/pages/fh/fhMenu.ts", // F&H desk menu; names the bid table in a comment
];

export function isSentinelService(code: string | null | undefined): boolean {
  return !!code && SENTINEL_SERVICE_CODES.includes(code);
}

export function isSentinelTemplate(code: string | null | undefined): boolean {
  return !!code && !FH_ONLY_TEMPLATE_CODES.includes(code);
}

/**
 * Services the Sentinel request form offers. An existing request that already
 * points at a non-drone service keeps that one option, so editing it does not
 * blank its service; new requests can only pick Sentinel services.
 */
export function sentinelServiceOptions<T extends { id: string; code: string }>(
  services: T[],
  keepServiceId?: string | null
): T[] {
  return services.filter((s) => isSentinelService(s.code) || (!!keepServiceId && s.id === keepServiceId));
}

/** Templates the Sentinel Documents page lists. */
export function sentinelTemplates<T extends { code: string }>(templates: T[]): T[] {
  return templates.filter((t) => isSentinelTemplate(t.code));
}
