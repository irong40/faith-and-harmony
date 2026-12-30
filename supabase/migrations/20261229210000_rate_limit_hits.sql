-- A shared counter for public functions (RISK-2026-12-29-004, message-api submit-message).
--
-- A limit kept in a function instance's memory resets whenever the platform starts another
-- instance, so it limits nothing. This keeps the count in the database: one row per bucket,
-- hashed key and time window, bumped atomically by public.take_rate_limit(). The function
-- passes a SHA-256 of the sender's email or address, so no personal data is stored here.
--
-- Nobody reads or writes the table directly: RLS is on, there is no policy, and all grants are
-- revoked. The function is SECURITY DEFINER and only the service role may call it.
-- A window's rows are deleted by the first call after they expire.
--
-- Apply this BEFORE deploying any function that uses it (message-api, quote-confirmation-email,
-- quote-request). message-api and quote-confirmation-email refuse with 503 when the counter
-- cannot be read; quote-request lets the lead through.
--
-- public.release_rate_limit() gives one call back, for a mail that Resend refused, so the
-- same confirmation can be tried again. It is the only way a count goes down.
--
-- Undo (run it AFTER every function that calls these is rolled back, from both branches:
-- message-api, quote-confirmation-email, quote-request; before that they would refuse or
-- stop counting):
--   drop function if exists public.release_rate_limit(text, text, integer);
--   drop function if exists public.take_rate_limit(text, text, integer, integer);
--   drop table if exists public.rate_limit_hits;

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

-- Returns true when this call is within p_max calls for the current window, false when over.
-- A refused call still counts, so hammering does not get cheaper once refused.
create or replace function public.take_rate_limit(
  p_bucket text,
  p_key text,
  p_max integer,
  p_window_seconds integer
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_window timestamptz;
  v_expires timestamptz;
  v_hits   integer;
begin
  if p_bucket is null or p_key is null or p_max is null or p_max < 1
     or p_window_seconds is null or p_window_seconds < 1 then
    raise exception 'take_rate_limit: bad arguments';
  end if;

  v_window := to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds);

  v_expires := v_window + make_interval(secs => p_window_seconds);

  insert into public.rate_limit_hits as r (bucket, key_hash, window_start, expires_at, hits)
  values (p_bucket, p_key, v_window, v_expires, 1)
  on conflict (bucket, key_hash, window_start) do update set hits = r.hits + 1
  returning r.hits into v_hits;

  if v_hits = 1 then
    delete from public.rate_limit_hits where expires_at < clock_timestamp();
  end if;

  return v_hits <= p_max;
end;
$$;

revoke all on function public.take_rate_limit(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.take_rate_limit(text, text, integer, integer) to service_role;

-- Gives back one call in the CURRENT window (never below zero). A call taken just before a window
-- ended and given back just after finds the new window; that is harmless, the new window starts
-- at zero anyway.
create or replace function public.release_rate_limit(
  p_bucket text,
  p_key text,
  p_window_seconds integer
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_window timestamptz;
begin
  if p_bucket is null or p_key is null or p_window_seconds is null or p_window_seconds < 1 then
    raise exception 'release_rate_limit: bad arguments';
  end if;
  v_window := to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds);
  update public.rate_limit_hits
     set hits = greatest(hits - 1, 0)
   where bucket = p_bucket and key_hash = p_key and window_start = v_window;
end;
$$;

revoke all on function public.release_rate_limit(text, text, integer) from public, anon, authenticated;
grant execute on function public.release_rate_limit(text, text, integer) to service_role;
