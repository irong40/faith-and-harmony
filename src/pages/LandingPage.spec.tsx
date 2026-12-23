// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import LandingPage from "./LandingPage";
import RequestQuoteForm from "@/components/landing/RequestQuoteForm";
import { COMPANY } from "@/lib/companyFacts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const page = () =>
  render(<HelmetProvider><MemoryRouter><LandingPage /></MemoryRouter></HelmetProvider>);

const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

function stubFetch() {
  const f = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", f);
  return f;
}
const sent = (f: ReturnType<typeof stubFetch>) => JSON.parse(f.mock.calls[0][1].body);

describe("Faith and Harmony homepage", () => {
  it("presents every service line, with Sentinel as one of them", () => {
    page();
    for (const n of ["Drone Services", "Cybersecurity", "Business Technology", "Contract Support", "Training and Consulting"])
      expect(screen.getByRole("heading", { name: n })).toBeTruthy();
  });

  it("states the SBA and Virginia SWaM certifications separately", () => {
    page();
    const text = (t: string) => screen.getByText(t, { exact: true }).parentElement!.textContent!;
    const federal = text("Federal certification");
    const state = text("State certification");
    expect(federal).toContain(COMPANY.sbaSdvosb);
    expect(federal).not.toMatch(/SWaM|Virginia/);
    expect(state).toContain(COMPANY.swam);
    expect(state).not.toMatch(/SBA|SDVOSB/);
  });
});

describe("certification badges", () => {
  it("shows both SBA icons and the Virginia SWaM badge", () => {
    page();
    for (const alt of [/Service-Disabled Veteran-Owned Certified/, /Administration: Veteran-Owned Certified/, /Certified SWaM/])
      expect(screen.getByAltText(alt)).toBeTruthy();
  });
});

describe("homepage inquiry form", () => {
  it("sends a non-drone request as a general inquiry, never to the flight proposal queue", async () => {
    const f = stubFetch();
    render(<RequestQuoteForm allServices />);
    type(/What do you need/, "cybersecurity");
    expect(screen.queryByLabelText("Airspace")).toBeNull();
    type(/^Name/, "Test Buyer");
    type(/^Email/, "buyer@example.com");
    type(/Describe what you need/, "Control assessment for a small office.");
    fireEvent.click(screen.getByRole("button", { name: /SEND REQUEST/ }));
    await waitFor(() => expect(f).toHaveBeenCalledOnce());
    expect(sent(f)).toMatchObject({ source: "web", service_line: "cybersecurity", job_type: "Cybersecurity" });
  });

  it("asks for a service before sending", () => {
    const f = stubFetch();
    render(<RequestQuoteForm allServices />);
    type(/^Name/, "Test Buyer");
    type(/^Email/, "buyer@example.com");
    type(/Describe what you need/, "Help.");
    fireEvent.click(screen.getByRole("button", { name: /SEND REQUEST/ }));
    expect(f).not.toHaveBeenCalled();
  });

  it("keeps drone requests on the existing proposal path", async () => {
    const f = stubFetch();
    render(<RequestQuoteForm />);
    expect(screen.queryByLabelText(/What do you need/)).toBeNull();
    type(/^Name/, "Test Client");
    type(/^Email/, "client@example.com");
    type(/^Phone/, "7575550100");
    type(/^Location/, "Norfolk");
    type(/Describe the job/, "Roof photos.");
    fireEvent.click(screen.getByRole("button", { name: /REQUEST MY QUOTE/ }));
    await waitFor(() => expect(f).toHaveBeenCalledOnce());
    expect(sent(f)).toMatchObject({ source: "web_form", service_line: "drone" });
  });
});
