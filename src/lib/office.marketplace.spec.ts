import { describe, expect, it } from "vitest";
import {
  airspaceTone,
  canClear,
  captureDate,
  capturePassed,
  clearedIds,
  missionTabs,
  pastMissionIds,
  flyableNow,
  interestPending,
  missionStatusTone,
  splitMissions,
  type OfficeMessage,
  type OfficeMission,
} from "./office";

const mission = (id: string, over: Partial<OfficeMission> = {}): OfficeMission => ({
  id,
  name: `M ${id}`,
  city: "Chesapeake",
  state: "Virginia",
  miles: 5,
  acres: 20,
  capture: "10/23/26",
  due: "10/31/26",
  deviation: "",
  flyguys_airspace: "",
  airspace_level: "NONE",
  airspace_text: "No authorization needed (Class G)",
  lat: 36.7,
  lng: -76.2,
  status: "open",
  interest_at: null,
  outcome_subject: null,
  outcome_at: null,
  ...over,
});

const msg = (body: string, over: Partial<OfficeMessage> = {}): OfficeMessage => ({
  id: body,
  created_at: new Date().toISOString(),
  kind: "interest",
  digest_date: null,
  item: null,
  body,
  picked_up_at: null,
  ledger_line: null,
  ...over,
});

describe("airspaceTone", () => {
  it("never shows an unknown verdict as clear", () => {
    expect(airspaceTone("UNKNOWN").tone).toBe("idle");
    expect(airspaceTone("garbage").label).toBe("Airspace unknown");
    expect(airspaceTone("NONE").tone).toBe("good");
    expect(airspaceTone("SKIP").tone).toBe("crit");
  });
});

describe("flyableNow", () => {
  it("is only Class G or easy LAANC", () => {
    expect(flyableNow(mission("1"))).toBe(true);
    expect(flyableNow(mission("2", { airspace_level: "EASY_LAANC" }))).toBe(true);
    expect(flyableNow(mission("3", { airspace_level: "DRONEZONE" }))).toBe(false);
    expect(flyableNow(mission("4", { airspace_level: "UNKNOWN" }))).toBe(false);
  });
});

describe("interestPending", () => {
  it("matches a mission inside a comma list, not a substring of another id", () => {
    expect(interestPending([msg("167155,171386")], "171386")).not.toBeNull();
    expect(interestPending([msg("1671550")], "167155")).toBeNull();
  });
  it("keeps a sent mission out of Open until the snapshot reports it (Codex re-review)", () => {
    expect(interestPending([msg("167155", { picked_up_at: "x", ledger_line: "SENDING interest to FlyGuys" })], "167155")).not.toBeNull();
    expect(interestPending([msg("167155", { picked_up_at: "x", ledger_line: "INTEREST SENT to FlyGuys: added 1 (167155)" })], "167155")).not.toBeNull();
    expect(interestPending([msg("167155", { picked_up_at: "x", ledger_line: "UNKNOWN delivery for 167155" })], "167155")).not.toBeNull();
    const { open, waiting } = splitMissions(
      [mission("167155")],
      [msg("167155", { picked_up_at: "x", ledger_line: "INTEREST SENT to FlyGuys: added 1 (167155)" })]
    );
    expect(open).toHaveLength(0);
    expect(waiting.map((m) => m.id)).toEqual(["167155"]);
  });
  it("lets the snapshot status win: a mission FlyGuys rejected is closed, not waiting", () => {
    const r = splitMissions(
      [mission("222222", { status: "rejected" }), mission("333333", { status: "unknown" })],
      [msg("222222,333333", { picked_up_at: "x", ledger_line: "INTEREST SENT to FlyGuys: added 0; no longer open 222222" })]
    );
    expect(r.lost.map((m) => m.id)).toEqual(["222222"]);
    expect(r.waiting.map((m) => m.id)).toEqual(["333333"]);
    expect(r.open).toHaveLength(0);
  });
  it("ignores refused or failed sends so the mission can be picked again", () => {
    expect(interestPending([msg("167155", { picked_up_at: "x", ledger_line: "FAILED interest for 167155" })], "167155")).toBeNull();
    expect(interestPending([msg("167155", { picked_up_at: "x", ledger_line: "REFUSED interest: x" })], "167155")).toBeNull();
  });
  it("ignores other message kinds", () => {
    expect(interestPending([msg("167155", { kind: "directive" })], "167155")).toBeNull();
  });
});

describe("splitMissions", () => {
  it("moves a mission to waiting as soon as interest is SENT, before the office collects it", () => {
    const { open, waiting } = splitMissions([mission("1"), mission("2")], [msg("2")]);
    expect(open.map((m) => m.id)).toEqual(["1"]);
    expect(waiting.map((m) => m.id)).toEqual(["2"]);
  });
  it("sorts open missions nearest first and files outcomes", () => {
    const r = splitMissions(
      [
        mission("far", { miles: 40 }),
        mission("near", { miles: 3 }),
        mission("lost", { status: "lost" }),
        mission("won", { status: "possible_award" }),
        mission("int", { status: "interested" }),
      ],
      []
    );
    expect(r.open.map((m) => m.id)).toEqual(["near", "far"]);
    expect(r.lost.map((m) => m.id)).toEqual(["lost"]);
    expect(r.award.map((m) => m.id)).toEqual(["won"]);
    expect(r.waiting.map((m) => m.id)).toEqual(["int"]);
  });
});

describe("missionStatusTone", () => {
  it("flags a possible award for attention", () => {
    expect(missionStatusTone("possible_award").tone).toBe("warn");
  });
});

describe("clear helpers (2026-12-25)", () => {
  const now = new Date(2026, 11, 25);
  it("reads M/D/YY capture dates and never calls an unreadable one past", () => {
    expect(capturePassed(mission("1", { capture: "10/23/26" }), now)).toBe(true);
    expect(capturePassed(mission("2", { capture: "12/25/26" }), now)).toBe(false);
    expect(capturePassed(mission("3", { capture: "12/26/26" }), now)).toBe(false);
    expect(capturePassed(mission("4", { capture: "?" }), now)).toBe(false);
    expect(capturePassed(mission("5", { capture: null }), now)).toBe(false);
    expect(capturePassed(mission("6", { capture: "13/45/26" }), now)).toBe(false);
  });
  it("refuses a date that rolls over, even when the rolled date would be past (qcheck r0 M8)", () => {
    // 2/30/26 would roll to 3/2/26 and 13/45/25 to 2/14/26, both before 12/25/26.
    expect(captureDate("2/30/26")).toBeNull();
    expect(captureDate("13/45/25")).toBeNull();
    expect(capturePassed(mission("7", { capture: "2/30/26" }), now)).toBe(false);
    expect(capturePassed(mission("8", { capture: "13/45/25" }), now)).toBe(false);
    expect(captureDate("2/28/26")?.getDate()).toBe(28);
  });
  it("offers Clear only for interested, unknown and finished missions, never the paid and flown ones", () => {
    expect(canClear(mission("1", { status: "interested" }))).toBe(true);
    expect(canClear(mission("2", { status: "unknown" }))).toBe(true);
    expect(canClear(mission("3", { status: "lost" }))).toBe(true);
    expect(canClear(mission("4", { status: "open" }))).toBe(false);
    expect(canClear(mission("5", { status: "possible_award" }))).toBe(false);
    expect(canClear(mission("169802", { status: "interested" }))).toBe(false);
    expect(canClear(mission("168637", { status: "lost" }))).toBe(false);
  });
  it("clear-all takes every past mission outside New, whatever its status, but never a protected one", () => {
    const missions = [
      mission("1", { status: "interested", capture: "10/23/26" }),
      mission("2", { status: "interested", capture: "12/30/26" }),
      mission("3", { status: "open", capture: "10/23/26" }),
      mission("169802", { status: "interested", capture: "10/23/26" }),
      mission("5", { status: "unknown", capture: "bad" }),
      // qcheck r0: past mission_email missions (live 167525, 169191, 170740) are cleared;
      // the protected mission_email 168637 is not.
      mission("167525", { status: "mission_email", capture: "11/17/26" }),
      mission("168637", { status: "mission_email", capture: "11/7/26" }),
      mission("9", { status: "possible_award", capture: "11/20/26" }),
      mission("10", { status: "lost", capture: "11/20/26" }),
      mission("11", { status: "declined", capture: "11/20/26" }),
      // An open mission with a pending interest shows in Waiting, so it is past and clearable too.
      mission("12", { status: "open", capture: "11/20/26" }),
    ];
    const tabs = missionTabs(missions, [msg("12", { kind: "interest" })]);
    expect(pastMissionIds(tabs, now).sort()).toEqual(["1", "10", "11", "12", "167525", "9"].sort());
  });
  it("hides ids from clear messages at once, but not from a refused or failed one", () => {
    const ids = clearedIds([
      msg("1,2", { kind: "clear" }),
      msg("3", { kind: "clear", ledger_line: "REFUSED: protected" }),
      msg("5", { kind: "clear", ledger_line: "FAILED clear: disk full" }),
      msg("4", { kind: "interest" }),
    ]);
    expect([...ids].sort()).toEqual(["1", "2"]);
  });
  it("never hides a protected id, even when a clear row names it (Codex C1)", () => {
    const ids = clearedIds([msg("167155,168637, 168933 169802", { kind: "clear" })]);
    expect([...ids]).toEqual(["167155"]);
  });
});
