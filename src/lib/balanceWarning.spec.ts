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
  it("has no em dash in the text shown to the admin", () => {
    expect(noPaidDepositWarning([])).not.toMatch(/\u2014/);
  });
});
