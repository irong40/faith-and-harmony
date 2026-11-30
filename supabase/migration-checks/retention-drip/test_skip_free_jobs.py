"""Rules check for 20261127150000_retention_drip_skip_free_jobs.sql on a throwaway local Postgres.

Builds minimal stand-ins for drone_jobs, clients, processing_templates and
scheduled_emails (only the columns the trigger function touches), applies the
original drip migration 20260728152300 (then enables the trigger, as live) and
the new migration, and checks:
  paid job (job_price > 0)  -> day-7 and day-30 rows queued
  free job (job_price = 0)  -> no rows
  unpriced job (NULL)       -> still queued (unchanged behaviour)
  is_test job               -> no rows (unchanged)
  rows queued before the migration are untouched by applying it
On Windows copy the tzdata package's zoneinfo folder into pgserver/pginstall/share/postgresql/timezone (the build ships none; the function uses America/New_York).
pgserver ships PostgreSQL 16; live is 17, so this is a rules check, not a version check.

    python -m venv .venv && .venv/Scripts/pip install pgserver "psycopg[binary]"
    .venv/Scripts/python test_skip_free_jobs.py      # exit 0 = all pass
"""
import sys, tempfile, uuid
from pathlib import Path
import pgserver, psycopg

MIG = Path(__file__).resolve().parents[2] / "migrations"
OLD = (MIG / "20260728152300_post_delivery_retention_drip.sql").read_text(encoding="utf-8")
NEW = (MIG / "20261127150000_retention_drip_skip_free_jobs.sql").read_text(encoding="utf-8")

STUBS = """
create role anon; create role authenticated; create role service_role;
create type drip_sequence_type as enum ('post_delivery','outreach');
create type scheduled_email_status as enum ('pending','sent','cancelled','failed');
create table clients (id uuid primary key default gen_random_uuid(), name text, company text, email text);
create table processing_templates (id uuid primary key default gen_random_uuid(), preset_name text);
create table drone_jobs (
  id uuid primary key default gen_random_uuid(), job_number text, client_id uuid,
  delivery_status text default 'not_ready', is_test boolean default false, job_price integer,
  delivery_email_to text, delivery_sent_at timestamptz, property_address text, site_address text,
  processing_template_id uuid);
create table scheduled_emails (
  id uuid primary key default gen_random_uuid(), lead_id uuid, recipient_email text, recipient_name text,
  sequence_type drip_sequence_type, sequence_step int, scheduled_for timestamptz,
  status scheduled_email_status default 'pending', context jsonb default '{}'::jsonb, skip_reason text);
"""
fails = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: fails.append(name)

with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
    srv = pgserver.get_server(d)
    with psycopg.connect(srv.get_uri(), autocommit=True) as c:
        c.execute(STUBS)
        c.execute(OLD)
        c.add_notice_handler(lambda n: print("  NOTICE", n.message_primary)) if "--debug" in sys.argv else None
        c.execute("set client_min_messages=log")
        c.execute("alter table drone_jobs enable trigger trg_post_delivery_drip_enroll")
        client = c.execute("insert into clients(name,email) values ('Client','c@example.test') returning id").fetchone()[0]
        def job(num, price, test=False):
            return c.execute("insert into drone_jobs(job_number,client_id,job_price,is_test) values (%s,%s,%s,%s) returning id",
                             (num, client, price, test)).fetchone()[0]
        def deliver(j): c.execute("update drone_jobs set delivery_status='sent' where id=%s", (j,))
        def rows(j): return c.execute("select count(*) from scheduled_emails where context->>'job_id'=%s", (str(j),)).fetchone()[0]
        # before the new migration: a free job IS enrolled (the bug), proving the test can fail
        pre_free, pre_paid = job('PRE-FREE', 0), job('PRE-PAID', 500)
        deliver(pre_free); deliver(pre_paid)
        check("old behaviour reproduced: free job enrolled before the fix (2 rows)", rows(pre_free) == 2)
        before = c.execute("select id, status::text, scheduled_for from scheduled_emails order by id").fetchall()
        c.execute(NEW)
        after = c.execute("select id, status::text, scheduled_for from scheduled_emails order by id").fetchall()
        check("existing queued rows untouched by the migration", before == after and len(after) == 4)
        paid, free, unpriced, test = job('PAID', 750), job('FREE', 0), job('NULLP', None), job('TEST', 750, True)
        for j in (paid, free, unpriced, test): deliver(j)
        check("paid job: both emails queued", rows(paid) == 2)
        check("free job: none queued", rows(free) == 0)
        check("unpriced (NULL) job: still queued", rows(unpriced) == 2)
        check("is_test job: none queued", rows(test) == 0)
        check("free job's status still became sent", c.execute("select delivery_status from drone_jobs where id=%s", (free,)).fetchone()[0] == 'sent')
        c.execute(NEW)
        check("migration is re-runnable", True)
    srv.cleanup()
sys.exit(1 if fails else 0)
