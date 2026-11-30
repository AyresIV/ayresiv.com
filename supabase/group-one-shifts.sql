-- Group One: shifts (start / end, saved). Run after group-one.sql and group-one-notify.sql. Safe to run again.

create table if not exists public.shifts (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  name       text not null,                       -- the rep's name when the shift started
  started_at timestamptz not null default now(),
  ended_at   timestamptz,                         -- null while the shift is running
  ended_by   text not null default '',            -- set when a manager closes someone else's shift
  check (ended_at is null or ended_at > started_at)
);
-- one running shift per rep
create unique index if not exists shifts_one_open on public.shifts (user_id) where ended_at is null;
create index if not exists shifts_started_idx on public.shifts (started_at);

alter table public.shifts enable row level security;
drop policy if exists "see own or manager" on public.shifts;
create policy "see own or manager" on public.shifts for select to authenticated
  using (user_id = auth.uid() or public.is_manager());
drop policy if exists "start own" on public.shifts;
create policy "start own" on public.shifts for insert to authenticated
  with check (user_id = auth.uid() and public.is_member());
drop policy if exists "end own or manager" on public.shifts;
create policy "end own or manager" on public.shifts for update to authenticated
  using (user_id = auth.uid() or public.is_manager())
  with check (user_id = auth.uid() or public.is_manager());

grant select, insert, update on public.shifts to authenticated;
grant select, insert, update, delete on public.shifts to service_role;

-- managers' dashboards update live when someone starts or ends a shift
do $$ begin
  alter publication supabase_realtime add table public.shifts;
exception when duplicate_object then null; end $$;
