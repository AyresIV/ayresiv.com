-- Group One: router replacements.
-- Paste this whole file into Supabase → SQL Editor → New query → Run. Safe to run again.

-- Who may use the app: anyone whose email is on an allowed domain, listed one by one, or a manager.
create table if not exists public.allowed_domains (domain text primary key);
create table if not exists public.allowed_emails  (email  text primary key);
alter table public.allowed_domains enable row level security;   -- no policies: hidden from the app
alter table public.allowed_emails  enable row level security;

-- Managers see the dashboard, and being listed here also lets them log in.
create table if not exists public.managers (email text primary key);
alter table public.managers enable row level security;          -- no policies: hidden from the app

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from allowed_emails  where email  = lower(auth.jwt() ->> 'email'))
      or exists (select 1 from managers        where email  = lower(auth.jwt() ->> 'email'))
      or exists (select 1 from allowed_domains where domain = split_part(lower(auth.jwt() ->> 'email'), '@', 2));
$$;

create or replace function public.is_manager() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from managers where email = lower(auth.jwt() ->> 'email'));
$$;
grant execute on function public.is_manager() to authenticated;

create table if not exists public.replacements (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  tz          text not null,
  cid         text not null,
  phone       text not null,
  router      text not null,
  date        date not null,
  reason      text not null default '',
  notes       text not null default '',
  status      text not null default 'pending' check (status in ('pending', 'noanswer', 'done')),
  claimed_by  text not null default '',
  tries       int  not null default 0,
  log         jsonb not null default '[]',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid default auth.uid()
);
create index if not exists replacements_date_idx on public.replacements (date);

-- The database itself refuses incomplete or malformed clients, whatever the app sends.
alter table public.replacements drop constraint if exists replacements_valid;
alter table public.replacements add constraint replacements_valid check (
  length(btrim(name)) >= 2
  and tz ~ '^[0-9]{9}$'
  and cid ~ '^[0-9]{1,12}$'
  and phone ~ '^0[0-9]{8,9}$'
  and length(btrim(router)) > 0
);

-- How the equipment reaches the client. Delivery needs a 2-hour window; the other ways have none.
-- '' is allowed only for replacements saved before this field existed.
alter table public.replacements add column if not exists method text not null default '';
alter table public.replacements add column if not exists slot   text not null default '';
alter table public.replacements drop constraint if exists replacements_method;
alter table public.replacements add constraint replacements_method check (
  method in ('', 'משלוח', 'חנות בזק', 'פלאפון', 'משווק חיצוני')
  and slot in ('', '08-10', '09-11', '10-12', '11-13', '12-14', '13-15', '14-16', '15-17', '16-18', '17-19', '18-20')
  and (method = 'משלוח') = (slot <> '')
);

alter table public.replacements enable row level security;
drop policy if exists "team only" on public.replacements;
create policy "team only" on public.replacements
  for all to authenticated using (public.is_member()) with check (public.is_member());

-- One action = one atomic update + one log line, so two reps never overwrite each other's log.
-- (group-one-notify.sql replaces this with a version that also handles assigned_to.)
create or replace function public.g1_update(p_id uuid, p_patch jsonb, p_entry jsonb)
returns public.replacements
language plpgsql security invoker set search_path = public as $$
declare r public.replacements;
begin
  update public.replacements t set
    name       = coalesce(p_patch ->> 'name', t.name),
    tz         = coalesce(p_patch ->> 'tz', t.tz),
    cid        = coalesce(p_patch ->> 'cid', t.cid),
    phone      = coalesce(p_patch ->> 'phone', t.phone),
    router     = coalesce(p_patch ->> 'router', t.router),
    method     = coalesce(p_patch ->> 'method', t.method),
    slot       = coalesce(p_patch ->> 'slot', t.slot),
    date       = coalesce((p_patch ->> 'date')::date, t.date),
    reason     = coalesce(p_patch ->> 'reason', t.reason),
    notes      = coalesce(p_patch ->> 'notes', t.notes),
    status     = coalesce(p_patch ->> 'status', t.status),
    claimed_by = coalesce(p_patch ->> 'claimed_by', t.claimed_by),
    tries      = t.tries + coalesce((p_patch ->> 'tries_inc')::int, 0),
    log        = t.log || jsonb_build_array(p_entry || jsonb_build_object('t', (extract(epoch from now()) * 1000)::bigint)),
    updated_at = now()
  where t.id = p_id
  returning * into r;
  return r;
end $$;

-- Logged-in users may reach the table; the "team only" policy above still decides which rows (none for outsiders).
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.replacements to authenticated;
grant execute on function public.is_member() to authenticated, anon;
grant execute on function public.g1_update(uuid, jsonb, jsonb) to authenticated;
revoke all on public.replacements from anon;

-- Live updates: every open app sees changes immediately.
do $$ begin
  alter publication supabase_realtime add table public.replacements;
exception when duplicate_object then null; end $$;

-- Access is by approved email, one row per rep (Table Editor → allowed_emails → Insert row).
-- Store emails in lowercase. A whole domain can still be allowed via allowed_domains.
-- insert into public.allowed_emails (email) values ('rep.name@gmail.com') on conflict do nothing;
