-- Rate limits, round 2 (qcheck r1 finding 6): a count given back goes to the hour it was taken from.
--
-- 20261229210000 gives a call back to the CURRENT window (release_rate_limit). A mail taken at
-- 10:59 and refused at 11:01 therefore came off the 11:00 hour, which let one extra mail through
-- that hour. That file is frozen (it may already be live), so this one ADDS two functions and
-- leaves the old ones exactly as they are:
--
--   take_rate_limit_w(bucket, key, max, window_seconds) -> jsonb {allowed, window_start}
--       same counting as take_rate_limit, and says which window the call was counted in.
--   release_rate_limit_at(bucket, key, window_start)
--       gives one call back to THAT window only (never below zero). If the window's row is
--       already gone, nothing happens: the count went away with the hour.
--
-- Works whether or not 20261229210000 is already applied, in either order: the table is created
-- here too with the same definition (create ... if not exists), and neither function calls
-- anything from the other file. Safe to run twice.
--
-- Apply this BEFORE deploying the functions that call take_rate_limit_w: quote-confirmation-email
-- (second deploy), quote-request, message-api. The functions deployed before it (round-1
-- quote-confirmation-email) call only the old functions and keep working.
--
-- Undo (AFTER those functions are rolled back; the table belongs to 20261229210000, leave it):
--   drop function if exists public.release_rate_limit_at(text, text, timestamptz);
--   drop function if exists public.take_rate_limit_w(text, text, integer, integer);

create table if not exists public.rate_limit_hits (
  bucket       text        not null,
  key_hash     text        not null,
  window_start timestamptz not null,
  expires_at   timestamptz not null,
  hits         integer     not null default 0,
  primary key (bucket, key_hash, window_start)
);

create index if not exists rate_limit_hits_expires_idx on public.rate_limit_hits (expires_at);

alter table public.rate_limit_hits enable row level security;
revoke all on public.rate_limit_hits from public, anon, authenticated;

create or replace function public.take_rate_limit_w(
  p_bucket text,
  p_key text,
  p_max integer,
  p_window_seconds integer
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_window timestamptz;
  v_hits   integer;
begin
  if p_bucket is null or p_key is null or p_max is null or p_max < 1
     or p_window_seconds is null or p_window_seconds < 1 then
    raise exception 'take_rate_limit_w: bad arguments';
  end if;

  v_window := to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds);

  insert into public.rate_limit_hits as r (bucket, key_hash, window_start, expires_at, hits)
  values (p_bucket, p_key, v_window, v_window + make_interval(secs => p_window_seconds), 1)
  on conflict (bucket, key_hash, window_start) do update set hits = r.hits + 1
  returning r.hits into v_hits;

  if v_hits = 1 then
    delete from public.rate_limit_hits where expires_at < clock_timestamp();
  end if;

  return jsonb_build_object('allowed', v_hits <= p_max, 'window_start', v_window);
end;
$$;

revoke all on function public.take_rate_limit_w(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.take_rate_limit_w(text, text, integer, integer) to service_role;

create or replace function public.release_rate_limit_at(
  p_bucket text,
  p_key text,
  p_window_start timestamptz
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_bucket is null or p_key is null or p_window_start is null then
    raise exception 'release_rate_limit_at: bad arguments';
  end if;
  update public.rate_limit_hits
     set hits = greatest(hits - 1, 0)
   where bucket = p_bucket and key_hash = p_key and window_start = p_window_start;
end;
$$;

revoke all on function public.release_rate_limit_at(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.release_rate_limit_at(text, text, timestamptz) to service_role;
