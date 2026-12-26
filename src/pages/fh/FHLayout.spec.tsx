// @vitest-environment jsdom
// WS-2 (test-plan.md): FH pages show the company name, phone and reply address
// from cowork-context/business-facts.md (mirrored in src/lib/companyFacts.ts).
// The literal values are written here on purpose, so a wrong value in either
// file fails this test.
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import FHLayout from "./FHLayout";

afterEach(() => cleanup());

const shell = () =>
  render(
    <MemoryRouter initialEntries={["/fh/contracts"]}>
      <Routes>
        <Route path="/fh/contracts" element={<FHLayout />} />
      </Routes>
    </MemoryRouter>,
  );

describe("FH shell company facts (WS-2)", () => {
  it("shows the legal name, phone and reply address from business-facts.md", () => {
    shell();
    const area = screen.getByTestId("fh-area");
    expect(area.textContent).toContain("Faith and Harmony LLC");
    const phone = screen.getByRole("link", { name: "757.843.8772" });
    expect(phone.getAttribute("href")).toBe("tel:7578438772");
    const mail = screen.getByRole("link", { name: "info@faithandharmonyllc.com" });
    expect(mail.getAttribute("href")).toBe("mailto:info@faithandharmonyllc.com");
  });
  it("never shows contact@ or the Sentinel address", () => {
    shell();
    const text = screen.getByTestId("fh-area").innerHTML;
    expect(text).not.toContain("contact@");
    expect(text).not.toContain("sentinelaerial.com");
  });
});
