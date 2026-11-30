-- Group One: assigning clients to reps + push notifications.
-- Run after group-one.sql. Safe to run again.
-- The last block (schedule) needs the real CRON_SECRET in place of <CRON_SECRET>; never commit it.

-- Who's on the team, so managers can pick a rep to assign. Each rep's app fills in their own row.
create table if not exists public.profiles (
  id         uuid primary key default auth.uid(),
  name       text not null,
  email      text not null,
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
drop policy if exists "team reads" on public.profiles;
create policy "team reads" on public.profiles for select to authenticated using (public.is_member());
drop policy if exists "own row" on public.profiles;
create policy "own row" on public.profiles for insert to authenticated with check (id = auth.uid() and public.is_member());
drop policy if exists "own row update" on public.profiles;
create policy "own row update" on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
grant select, insert, update on public.profiles to authenticated;

-- When each rep last had the app open (the app updates it every couple of minutes while open).
alter table public.profiles add column if not exists last_seen timestamptz;

-- The rep a client belongs to (set by a manager, or by a rep taking it themselves).
alter table public.replacements add column if not exists assigned_to uuid references public.profiles (id) on delete set null;

-- One row per phone that turned notifications on.
create table if not exists public.push_subs (
  endpoint   text primary key,
  user_id    uuid not null default auth.uid(),
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);
alter table public.push_subs enable row level security;
drop policy if exists "own phones" on public.push_subs;
create policy "own phones" on public.push_subs for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_member());
grant select, insert, update, delete on public.push_subs to authenticated;

-- Same atomic update as before, plus assigned_to, and every log line now records who (uid) did it.
create or replace function public.g1_update(p_id uuid, p_patch jsonb, p_entry jsonb)
returns public.replacements
language plpgsql security invoker set search_path = public as $$
declare r public.replacements;
begin
  update public.replacements t set
    name        = coalesce(p_patch ->> 'name', t.name),
    tz          = coalesce(p_patch ->> 'tz', t.tz),
    cid         = coalesce(p_patch ->> 'cid', t.cid),
    phone       = coalesce(p_patch ->> 'phone', t.phone),
    router      = coalesce(p_patch ->> 'router', t.router),
    method      = coalesce(p_patch ->> 'method', t.method),
    slot        = coalesce(p_patch ->> 'slot', t.slot),
    date        = coalesce((p_patch ->> 'date')::date, t.date),
    reason      = coalesce(p_patch ->> 'reason', t.reason),
    notes       = coalesce(p_patch ->> 'notes', t.notes),
    status      = coalesce(p_patch ->> 'status', t.status),
    claimed_by  = coalesce(p_patch ->> 'claimed_by', t.claimed_by),
    assigned_to = case when p_patch ? 'assigned_to' then nullif(p_patch ->> 'assigned_to', '')::uuid else t.assigned_to end,
    tries       = t.tries + coalesce((p_patch ->> 'tries_inc')::int, 0),
    log         = t.log || jsonb_build_array(p_entry || jsonb_build_object(
                    't', (extract(epoch from now()) * 1000)::bigint, 'uid', auth.uid())),
    updated_at  = now()
  where t.id = p_id
  returning * into r;
  return r;
end $$;
grant execute on function public.g1_update(uuid, jsonb, jsonb) to authenticated;

-- The "Notify" function reads with the service role; this project doesn't grant new tables to it automatically.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.replacements, public.profiles, public.push_subs,
  public.managers, public.allowed_emails, public.allowed_domains to service_role;

-- Schedule: every 5 minutes the "notify" function checks what is due
-- (09:00 morning summary, 13:00 unhandled clients, 18:00 report, retry reminders 20 minutes after "no answer" or a postponed date).
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$ begin perform cron.unschedule('group-one-tick'); exception when others then null; end $$;
select cron.schedule('group-one-tick', '*/5 * * * *', $cron$
  select net.http_post(
    url     := 'https://snaybomekiisayqeasxe.supabase.co/functions/v1/Notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
    body    := '{"type":"tick"}'::jsonb
  );
$cron$);
