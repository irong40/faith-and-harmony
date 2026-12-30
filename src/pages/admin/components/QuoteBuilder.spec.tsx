import { describe, it, expect } from "vitest";

/**
 * QuoteBuilder deposit percentage tests.
 *
 * These tests verify that the deposit calculation and UI text use 50%
 * (the correct business requirement), not 25%.
 *
 * We test the logic by reading the source file as text rather than rendering
 * the React component, because the component depends on a deep Supabase +
 * React Query stack that is expensive to mock for a simple string/math fix.
 */

import { readFileSync } from "fs";
import { resolve } from "path";

const quoteBuilderSource = readFileSync(
  resolve(__dirname, "QuoteBuilder.tsx"),
  "utf-8"
);

const edgeFnSource = readFileSync(
  resolve(__dirname, "../../../../supabase/functions/create-deposit-invoice/index.ts"),
  "utf-8"
);

describe("QuoteBuilder deposit percentage", () => {
  it("calculates suggestedDeposit at 50% (0.5), not 25%", () => {
    expect(quoteBuilderSource).toContain("total * 0.5");
    expect(quoteBuilderSource).not.toContain("total * 0.25");
  });

  it("shows 'Suggested 50%' in the placeholder text", () => {
    expect(quoteBuilderSource).toContain("Suggested 50%");
    expect(quoteBuilderSource).not.toContain("Suggested 25%");
  });

  it("shows '50% deposit' in the suggestion text", () => {
    expect(quoteBuilderSource).toContain("50% deposit");
    expect(quoteBuilderSource).not.toContain("25% deposit");
  });
});

describe("create-deposit-invoice deposit percentage", () => {
  // These two tests used to demand a fixed "50% deposit" in the function. Every live quote with a deposit is at
  // 25%, so the invoice told customers the wrong percentage. The percentage now comes from the quote's own
  // deposit and total; the Deno tests in create-deposit-invoice/index.spec.ts run it with 25%, 33.33% and 50%.
  it("invoice text does not hard-code a percentage; it is worked out from the quote", () => {
    expect(edgeFnSource).not.toContain("50% deposit");
    expect(edgeFnSource).not.toContain("25% deposit");
    expect(edgeFnSource).toContain("percentLabel(quote.deposit_amount, quote.total)");
  });

  it("line item name has no fixed percentage either", () => {
    expect(edgeFnSource).not.toContain("Deposit (50%)");
    expect(edgeFnSource).not.toContain("Deposit (25%)");
    expect(edgeFnSource).toContain("`Deposit (${pct})`");
  });
});
