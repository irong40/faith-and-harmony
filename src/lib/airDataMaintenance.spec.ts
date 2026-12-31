import { webcrypto } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { previewAirDataMaintenance } from './airDataMaintenance';

beforeAll(() => { vi.stubGlobal('crypto', webcrypto); });
const columns = ['Equipment Name', 'Equipment Serial Number', 'Service Name', 'Service Status', 'Completed By',
  'Completed On', 'Due Since', 'Flights included in service', 'Airtime Mins included in service',
  'Battery Charges included in service', 'Service Notes'];
const service = (serial: string, name: string, date: string, status = 'Completed', notes = '') =>
  [serial, serial, name, status, 'Test operator', date, '', '10', '12', '1', notes];
const table = (...rows: string[][]) => [columns, ...rows].map((r) => r.join('\t')).join('\n');
const drone = 'TEST-DRONE-1', battery = 'TEST-BATTERY-1';
const fleet = { aircraft: [{ id: 'aircraft-1', serial_number: drone }], battery: [{ id: 'battery-1', serial_number: battery }] };
const run = (input: string, existing: Parameters<typeof previewAirDataMaintenance>[2] = [], targets = fleet) =>
  previewAirDataMaintenance(input, targets, existing, '2026-12-05');

describe('AirData completed maintenance import', () => {
  it('previews six completed services and flags all six as existing on replay', async () => {
    const input = table(
      service(battery, 'Basic Battery', '2026-08-14'), service(battery, 'Basic Battery', '2026-08-13'),
      service(drone, 'Basic Drone', '2026-07-09'), service(battery, 'Basic Battery', '2026-06-12'),
      service(battery, 'Basic Battery', '2026-04-20'), service(drone, 'Basic Drone', '2026-04-20'),
    );
    const a = await run(input);
    expect(a.map((r) => r.status)).toEqual(Array(6).fill('ready'));
    const saved = a.map((r) => r.payload!);
    expect(new Set(saved.map((r) => r.id)).size).toBe(6);
    expect(saved[0]).toMatchObject({ equipment_type: 'battery', aircraft_id: null, component_id: battery, equipment_id: 'battery-1' });
    expect(saved[2]).toMatchObject({ equipment_type: 'aircraft', aircraft_id: 'aircraft-1', maintenance_type: 'service' });
    expect(saved[2]).not.toHaveProperty('flight_hours_at_service');
    expect(saved[2]).not.toHaveProperty('next_due_date');
    const again = await run(input, saved.map(({ id, equipment_type, equipment_id, performed_at }) =>
      ({ id: id!, equipment_type, equipment_id, performed_at: performed_at! })));
    expect(again.map((r) => r.status)).toEqual(Array(6).fill('duplicate'));
    expect(again.every((r) => !r.payload)).toBe(true);
  });

  it('skips open items, invalid dates and wrong, missing or ambiguous serials', async () => {
    const actual = await run(table(
      service(drone, 'Basic Drone', '2026-08-14', 'Due'),
      service(drone, 'Basic Drone', '2026-09-31'),
      service(drone, 'Basic Drone', '2026-12-06'),
      service(battery, 'Basic Drone', '2026-08-14'),
      service('', 'Basic Drone', '2026-08-14'),
      service(drone, 'Unspecified inspection', '2026-08-14'),
    ));
    expect(actual.map((r) => r.status)).toEqual(['skipped', 'review', 'review', 'review', 'review', 'review']);
    expect(actual.every((r) => !r.payload)).toBe(true);
    const ambiguous = await run(table(service(drone, 'Basic Drone', '2026-08-14')), [],
      { ...fleet, aircraft: [...fleet.aircraft, { id: 'other', serial_number: drone.toLowerCase() }] });
    expect(ambiguous[0].reason).toMatch(/More than one/);
  });

  it('identifies within-report repeats, conflicting rows and possible prior manual entries', async () => {
    const s = service(drone, 'Basic Drone', '2026-07-09');
    expect((await run(table(s,s))).map((r) => r.status)).toEqual(['ready', 'duplicate']);
    expect((await run(table(s,service(drone,'Basic Drone','2026-07-09','Completed','different')))).map((r) => r.status)).toEqual(['review','review']);
    expect((await run(table(s), [{ id: 'manual', equipment_type: 'aircraft', equipment_id: 'aircraft-1', performed_at: '2026-07-09T14:00:00Z' }]))[0].status).toBe('review');
  });

  it('supports quoted CSV and rejects wrong headers', async () => {
    const csv = [columns,service(drone,'Basic Drone','2026-07-09','Completed','Observed, no issue\nQuote "check".')]
      .map((r) => r.map((c) => '"' + c.replace(/"/g,'""') + '"').join(',')).join('\r\n');
    expect((await run(csv))[0].payload?.notes).toBe('Observed, no issue\nQuote "check".');
    await expect(run('Date,Flight time\n2026-07-09,31')).rejects.toThrow(/Maintenance Report/);
  });
});
