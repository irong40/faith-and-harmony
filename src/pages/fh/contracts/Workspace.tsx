// Contract workspace pieces (PREVIEW, synthetic data, every action disabled).
// Layout order: "Your part" first, "Office is doing" beside it, then the tabs.
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DisabledAction, Unknown } from "./ContractsViews";
import { FH_BASE } from "@/pages/fh/FHLayout";
import { workspaceFor, type YourPart } from "./workspaceFixtures";

function day(iso: string | null): string {
  if (!iso) return "Unknown: due date";
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
}

function Part({ id, p, first }: { id: string; p: YourPart; first?: boolean }) {
  return (
    <div className="space-y-2" data-testid="your-part-item">
      <p className="font-medium" data-testid={first ? "your-part-next" : undefined}>{p.next}</p>
      <p>Due: {day(p.due)}</p>
      <p>Document: {p.document ?? <Unknown>none</Unknown>}</p>
      <div className="flex flex-wrap items-center gap-3">
        <DisabledAction label={p.button} note="Adam only" />
        {p.tab && <Link to={`${FH_BASE}/${id}?tab=${p.tab}`} className="py-2 underline underline-offset-2">See the record</Link>}
      </div>
    </div>
  );
}

export function WorkspacePanel({ id }: { id: string }) {
  const ws = workspaceFor(id);
  return (
    <div className="grid gap-3 md:grid-cols-2" data-testid="workspace">
      <Card data-testid="your-part" className="border-2" style={{ borderColor: "#DFAE62" }}>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Your part</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {ws?.yourPart ? (
            <>
              <Part id={id} p={ws.yourPart} first />
              {ws.yourPartMore && ws.yourPartMore.length > 0 && (
                <details className="border-t pt-2">
                  <summary className="min-h-11 cursor-pointer py-2 font-medium" data-testid="your-part-more">
                    {ws.yourPartMore.length} more for you, next due first
                  </summary>
                  <ul className="space-y-4 divide-y [&>li]:pt-3">
                    {ws.yourPartMore.map((p) => <li key={p.next}><Part id={id} p={p} /></li>)}
                  </ul>
                </details>
              )}
            </>
          ) : (
            <p className="text-muted-foreground">Nothing is waiting on you for this contract.</p>
          )}
        </CardContent>
      </Card>
      <Card data-testid="office-doing">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Office is doing</CardTitle>
        </CardHeader>
        <CardContent className="text-sm">
          {ws && ws.officeDoing.length > 0 ? (
            <ul className="space-y-2">
              {ws.officeDoing.map((t) => (
                <li key={t.task} className="rounded-md border p-2" data-testid="office-task">
                  <p>{t.task}</p>
                  <p className="text-xs text-muted-foreground">
                    Owner: {t.owner} · Due: {day(t.due)}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">No office task on record.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function CorrespondenceTab({ id }: { id: string }) {
  const ws = workspaceFor(id);
  if (!ws || ws.correspondence.length === 0) return <p className="text-sm text-muted-foreground">No correspondence on record.</p>;
  return (
    <div className="space-y-4 text-sm" data-testid="correspondence">
      <ul className="space-y-2">
        {ws.correspondence.map((m) => (
          <li key={m.id} className="rounded-md border p-3" data-testid="message">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{m.direction === "in" ? "received" : "sent"}</Badge>
              {m.isNew && m.direction === "in" && <Badge variant="secondary">new reply</Badge>}
              <span className="font-medium">{m.subject}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {m.from} · {day(m.date)}
            </p>
            <p className="mt-1">{m.body}</p>
          </li>
        ))}
      </ul>
      {ws.drafts.length > 0 && (
        <div className="space-y-2">
          <p className="font-medium">Draft replies (only Adam sends)</p>
          {ws.drafts.map((d) => (
            <div key={d.id} className="rounded-md border border-dashed p-3" data-testid="draft-reply">
              <p className="text-xs text-muted-foreground">
                To {d.to} · prepared by {d.preparedBy}
              </p>
              <p className="font-medium">{d.subject}</p>
              <p className="mt-1">{d.body}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <DisabledAction label="Send" note="Adam only" />
                <DisabledAction label="Edit draft" />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function NotesTab({ id }: { id: string }) {
  const notes = workspaceFor(id)?.notes ?? [];
  return notes.length ? (
    <ul className="list-disc space-y-1 pl-5 text-sm">{notes.map((n) => <li key={n}>{n}</li>)}</ul>
  ) : (
    <p className="text-sm text-muted-foreground">No notes on record.</p>
  );
}

export function FilesTab({ id }: { id: string }) {
  const files = workspaceFor(id)?.files ?? [];
  return (
    <div className="space-y-2 text-sm">
      {files.length ? <ul className="space-y-1">{files.map((f) => <li key={f}>{f}</li>)}</ul> : <p className="text-muted-foreground">No files on record.</p>}
      <DisabledAction label="Upload" />
    </div>
  );
}
