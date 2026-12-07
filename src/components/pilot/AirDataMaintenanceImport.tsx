import { useState, type ChangeEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useAllBatteries } from '@/hooks/useFleet';
import { supabase } from '@/integrations/supabase/client';
import { previewAirDataMaintenance, type AirDataTarget, type AirDataRow } from '@/lib/airDataMaintenance';
import type { MaintenanceLogEntry } from '@/types/fleet';
import type { Database } from '@/integrations/supabase/types';

type LogInsert = Database['public']['Tables']['maintenance_log']['Insert'];

export default function AirDataMaintenanceImport({ aircraft, existing, blocked }: {
  aircraft: AirDataTarget[]; existing: MaintenanceLogEntry[]; blocked: boolean;
}) {
  const batteries = useAllBatteries();
  const qc = useQueryClient();
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState<AirDataRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const save = useMutation({
    mutationFn: async (payload: LogInsert[]) => {
      // The existing PK prevents duplicates even if two sessions confirm at once.
      const { data, error } = await supabase.from('maintenance_log')
        .upsert(payload, { onConflict: 'id', ignoreDuplicates: true }).select('id');
      if (error) throw error;
      return new Set((data ?? []).map((row) => row.id));
    },
    onSuccess: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['maintenance-log'] }),
      qc.invalidateQueries({ queryKey: ['maintenance-log-all'] }),
    ]),
  });
  const locked = busy || save.isPending;
  const unavailable = blocked || batteries.isLoading || !!batteries.error;
  const ready = preview?.flatMap((r) => r.payload ? [r.payload] : []) ?? [];

  function setReport(value: string) {
    setInput(value); setPreview(null); setError(''); setMessage('');
  }
  async function fromFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    setReport('');
    if (file.size > 750_000) { setError('Report is too large. Export a smaller date range.'); return; }
    setBusy(true);
    try { setReport(await file.text()); }
    catch { setError('Could not read this file. Try pasting the report table.'); }
    finally { setBusy(false); }
  }
  async function getPreview() {
    if (unavailable || locked) return;
    setBusy(true); setPreview(null); setError(''); setMessage('');
    try {
      const dayParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const day = ['year', 'month', 'day'].map((type) => dayParts.find((p) => p.type === type)?.value).join('-');
      setPreview(await previewAirDataMaintenance(input, { aircraft, battery: batteries.data ?? [] }, existing, day));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read this report.');
    } finally { setBusy(false); }
  }
  async function saveReady() {
    if (!ready.length || unavailable || locked) return;
    setError('');
    try {
      const saved = await save.mutateAsync(ready);
      setPreview((rows) => rows?.map((r) => r.payload ? {
        ...r, payload: undefined, status: saved.has(r.payload.id ?? '') ? 'saved' : 'duplicate',
        reason: saved.has(r.payload.id ?? '') ? 'Saved to CRM.' : 'Already in CRM. Not overwritten.',
      } : r) ?? null);
      setMessage(`Saved ${saved.size} completed service record(s); ${ready.length - saved.size} already existed. Flight hours were not changed.`);
    } catch (cause) {
      const detail = cause && typeof cause === 'object' && 'message' in cause ? String(cause.message) : 'Try again after checking your connection.';
      setError(`Maintenance was not saved: ${detail}`);
    }
  }
  return (
    <Card className="mt-6 print:hidden">
      <CardHeader className="pb-2"><CardTitle className="text-base">Import AirData maintenance report</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>In <a className="underline" href="https://app.airdata.com/main?report=last" target="_blank" rel="noreferrer">AirData Reports</a>, open a Maintenance Report. Copy its table with the headings, or upload the report CSV. Only completed services with an exact equipment serial match can be saved.</p>
        <div>
          <Label htmlFor="airdata-maintenance-paste">Paste AirData maintenance table</Label>
          <Textarea id="airdata-maintenance-paste" rows={4} disabled={locked} value={input} onChange={(e) => setReport(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="airdata-maintenance-file">Or choose an AirData maintenance CSV</Label>
          <Input id="airdata-maintenance-file" type="file" accept=".csv,text/csv" disabled={locked} onChange={fromFile} />
        </div>
        {unavailable && !batteries.isLoading && <p role="alert">Fleet records could not be loaded. Import is disabled until they are available.</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button type="button" variant="outline" onClick={getPreview} disabled={!input.trim() || locked || unavailable}>Preview maintenance import</Button>
        {message && <p role="status">{message}</p>}
        {preview && (
          <div className="space-y-3">
            <p>{ready.length} ready to save. Rows marked review, skipped, or duplicate will not be saved.</p>
            <div className="overflow-auto">
              <table className="w-full text-left">
                <caption className="sr-only">AirData maintenance import preview</caption>
                <thead><tr>{['Row','Equipment','Source serial','Service','Completed on','Status','Details'].map((label) => <th scope="col" className="px-2 py-1" key={label}>{label}</th>)}</tr></thead>
                <tbody>{preview.map((r) => (
                  <tr className="border-t" key={r.line}>
                    <td className="px-2 py-1">{r.line}</td><td className="px-2 py-1">{r.equipment || 'Unknown'}</td>
                    <td className="px-2 py-1">{r.serial || 'Unknown'}</td>
                    <td className="px-2 py-1">{r.service || 'Unknown'}</td><td className="px-2 py-1">{r.date || 'Unknown'}</td>
                    <td className="px-2 py-1"><Badge variant="secondary">{r.status}</Badge></td><td className="px-2 py-1">{r.reason}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <Button type="button" onClick={saveReady} disabled={!ready.length || locked || unavailable}>Save {ready.length} matched record(s)</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
