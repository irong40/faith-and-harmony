// PREVIEW ONLY. Contract workspace and correspondence fixtures. Every message,
// person, address and file here is SYNTHETIC. No real mail is read or stored.

import { AWARDED, contractOfficeDoing, contractYourPart } from "./contractMgmt";

export interface YourPart {
  next: string;
  due: string | null; // ISO date
  document: string | null;
  button: string;
  /** Tab in the workspace that shows the record. */
  tab?: string;
}

export interface OfficeTask {
  task: string;
  owner: string;
  due: string | null;
}

export interface CorrespondenceMessage {
  id: string;
  direction: "in" | "out";
  from: string;
  date: string; // ISO
  subject: string;
  body: string;
  isNew: boolean;
}

export interface DraftReply {
  id: string;
  to: string;
  subject: string;
  body: string;
  preparedBy: string;
}

export interface Workspace {
  opportunityId: string;
  waitingOnYou: boolean;
  yourPart: YourPart | null;
  /** Items after the next one, next due first. */
  yourPartMore?: YourPart[];
  officeDoing: OfficeTask[];
  notes: string[];
  files: string[];
  correspondence: CorrespondenceMessage[];
  drafts: DraftReply[];
}

export const WORKSPACES: Workspace[] = [
  {
    opportunityId: "synthetic-0001",
    waitingOnYou: true,
    yourPart: {
      next: "Approve the clarification question to the buyer about the submission method",
      due: "2026-12-30",
      document: "Draft clarification reply (below, Correspondence tab)",
      button: "Review and send",
    },
    officeDoing: [
      { task: "Request a supplier quote for the radio kits", owner: "bd-contracts-officer", due: "2027-01-02" },
      { task: "Fill the finance gate once the quote arrives", owner: "finance-officer", due: "2027-01-03" },
    ],
    notes: ["SYNTHETIC note: portal and Attachment 3 disagree on how to submit. Ask before pricing."],
    files: ["SYNTHETIC Attachment 3 (price sheet).pdf", "SYNTHETIC capability statement draft.pdf"],
    correspondence: [
      {
        id: "synthetic-msg-1",
        direction: "out",
        from: "Faith and Harmony LLC (synthetic)",
        date: "2026-12-20T15:00:00Z",
        subject: "SYNTHETIC: Question on SYNTH-SOL-0001",
        body: "Synthetic outbound question. No real recipient.",
        isNew: false,
      },
      {
        id: "synthetic-msg-2",
        direction: "in",
        from: "SYNTHETIC Contracting Office (not a real person)",
        date: "2026-12-23T14:30:00Z",
        subject: "SYNTHETIC: Re: Question on SYNTH-SOL-0001",
        body: "Synthetic reply. Paper submission is preferred; see the amendment once posted.",
        isNew: true,
      },
    ],
    drafts: [
      {
        id: "synthetic-draft-1",
        to: "SYNTHETIC Contracting Office (not a real person)",
        subject: "SYNTHETIC: Re: Question on SYNTH-SOL-0001",
        body: "Synthetic draft. Thank you. Please confirm whether the electronic price total in Attachment 3 is still required.",
        preparedBy: "bd-contracts-officer",
      },
    ],
  },
  {
    opportunityId: "synthetic-0003",
    waitingOnYou: false,
    yourPart: null,
    officeDoing: [{ task: "Wait for the buyer's delivery-location answer", owner: "bd-contracts-officer", due: "2027-01-05" }],
    notes: [],
    files: [],
    correspondence: [
      {
        id: "synthetic-msg-3",
        direction: "out",
        from: "Faith and Harmony LLC (synthetic)",
        date: "2026-12-19T16:00:00Z",
        subject: "SYNTHETIC: Delivery location for SYNTH-SOL-0003",
        body: "Synthetic outbound question. No real recipient.",
        isNew: false,
      },
    ],
    drafts: [],
  },
  // Awarded contracts: both columns are worked out from the contract record, never typed in.
  ...AWARDED.map((c): Workspace => {
    const [next = null, ...more] = contractYourPart(c);
    return {
      opportunityId: c.opp.id, waitingOnYou: next != null, yourPart: next, yourPartMore: more, officeDoing: contractOfficeDoing(c),
      notes: [], files: c.mods.map((m) => m.doc), correspondence: [], drafts: [],
    };
  }),
];

export function workspaceFor(id: string): Workspace | undefined {
  return WORKSPACES.find((w) => w.opportunityId === id);
}

export function hasNewReply(id: string): boolean {
  return (workspaceFor(id)?.correspondence ?? []).some((m) => m.isNew && m.direction === "in");
}
