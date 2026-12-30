import { describe, expect, it } from "vitest";
import { noPaidDepositWarning } from "./balanceWarning";

describe("noPaidDepositWarning", () => {
  it("is silent when the deposit is paid", () => {
    expect(noPaidDepositWarning([{ payment_type: "deposit", status: "paid" }])).toBeNull();
  });
  it("warns when there is no deposit row at all", () => {
    expect(noPaidDepositWarning([])).toMatch(/No paid deposit/);
    expect(noPaidDepositWarning(null)).toMatch(/No paid deposit/);
  });
  it("warns for a pending, overdue or waived deposit, and ignores a paid balance row", () => {
    for (const status of ["pending", "overdue", "waived"]) {
      expect(noPaidDepositWarning([{ payment_type: "deposit", status }])).toMatch(/No paid deposit/);
    }
    expect(noPaidDepositWarning([{ payment_type: "balance", status: "paid" }])).toMatch(/No paid deposit/);
  });
  it("says the lookup failed, and does not claim there is no paid deposit, when the deposit could not be read", () => {
    const w = noPaidDepositWarning([], true);
    expect(w).toMatch(/could not be looked up/);
    expect(w).not.toMatch(/No paid deposit/);
    expect(noPaidDepositWarning([{ payment_type: "deposit", status: "paid" }], true)).toMatch(/could not be looked up/);
    expect(w).not.toMatch(/\u2014/);
  });
  it("has no em dash in the text shown to the admin", () => {
    expect(noPaidDepositWarning([])).not.toMatch(/\u2014/);
  });
});

// Both pages with a "Send Balance Invoice" button must ask before they invoke it. The pages are too heavy to mount
// here, so this checks the order in the source: the question comes first, and a lookup error is passed on as such.
import { readFileSync } from "node:fs";
describe.each(["DroneJobDetail.tsx", "DeliveryReview.tsx"])("%s asks about the deposit before the balance invoice", (file) => {
  const src = readFileSync(`src/pages/admin/${file}`, "utf8");
  it("calls noPaidDepositWarning, with the lookup error, before create-balance-invoice", () => {
    const ask = src.indexOf("noPaidDepositWarning(depositRows, !!depositError)");
    const send = src.indexOf('invoke("create-balance-invoice"');
    expect(ask).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(ask);
    expect(src.slice(ask, send)).toMatch(/window\.confirm\(warning\)/);
  });
});
