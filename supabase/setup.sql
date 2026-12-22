-- =====================================================================
-- Lab sample tracker: database setup for Supabase
-- Run once in Supabase: SQL Editor → New query → paste all → Run.
--
-- BEFORE RUNNING: edit the email address in section 7 to your own
-- (the address you will sign in with). Add the rest of the lab later
-- from the app's Settings page.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. Who is allowed in
-- ---------------------------------------------------------------------
create table if not exists public.lab_members (
  email     text primary key check (email = lower(email)),
  added_at  timestamptz not null default now()
);

create or replace function public.is_lab_member()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.lab_members
    where email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

create or replace function public.current_actor()
returns text language sql stable
as $$ select coalesce(auth.jwt() ->> 'email', 'system') $$;

-- ---------------------------------------------------------------------
-- 2. Storage units (freezers, fridge) and their layout
-- ---------------------------------------------------------------------
create table if not exists public.units (
  id                uuid primary key default gen_random_uuid(),
  name              text not null unique,
  code              text not null unique,
  shelves           int  not null check (shelves between 1 and 20),
  racks_per_shelf   int  not null check (racks_per_shelf between 1 and 20),
  drawers_per_rack  int  not null check (drawers_per_rack between 1 and 20),
  boxes_per_drawer  int  not null check (boxes_per_drawer between 1 and 20),
  sort_order        int  not null default 0,
  created_at        timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 3. Boxes. A box sits in one slot: unit / shelf / rack / drawer / slot.
--    unit_id = null means the box is not currently in a freezer.
-- ---------------------------------------------------------------------
create table if not exists public.boxes (
  id          uuid primary key default gen_random_uuid(),
  box_code    text not null unique,
  label       text,
  owner       text,
  project     text,
  color       text not null default 'blue',
  rows        int  not null default 9 check (rows between 1 and 26),
  cols        int  not null default 9 check (cols between 1 and 26),
  unit_id     uuid references public.units(id) on delete restrict,
  shelf       int,
  rack        int,
  drawer      int,
  slot        int,
  notes       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  text,
  constraint boxes_location_complete check (
    (unit_id is null and shelf is null and rack is null and drawer is null and slot is null)
    or (unit_id is not null and shelf >= 1 and rack >= 1 and drawer >= 1 and slot >= 1)
  )
);
create unique index if not exists boxes_one_per_slot
  on public.boxes (unit_id, shelf, rack, drawer, slot) where unit_id is not null;

-- ---------------------------------------------------------------------
-- 4. Samples (one row per tube). Taken-out samples keep their row,
--    with status changed, so the history stays.
-- ---------------------------------------------------------------------
create table if not exists public.samples (
  id            uuid primary key default gen_random_uuid(),
  sample_code   text not null unique,
  box_id        uuid references public.boxes(id) on delete set null,
  position      text check (position ~ '^[A-Z][0-9]{1,2}$'),
  project       text,
  subject_code  text,
  timepoint     text,
  sample_type   text,
  aliquot       int,
  volume_ul     numeric,
  date_stored   date default current_date,
  stored_by     text,
  status        text not null default 'In freezer'
                check (status in ('In freezer','Used up','Discarded','Shipped / transferred','Missing')),
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  updated_by    text,
  constraint samples_in_freezer_has_place check (
    status <> 'In freezer' or (box_id is not null and position is not null)
  )
);
-- Only one sample "In freezer" per box position:
create unique index if not exists samples_one_per_position
  on public.samples (box_id, position) where status = 'In freezer';
create index if not exists samples_box_idx on public.samples (box_id);

-- ---------------------------------------------------------------------
-- 5. Activity log, written automatically by the database
-- ---------------------------------------------------------------------
create table if not exists public.activity_log (
  id       bigint generated always as identity primary key,
  at       timestamptz not null default now(),
  actor    text,
  action   text not null,
  entity   text not null,
  code     text,
  details  text
);
create index if not exists activity_log_at_idx   on public.activity_log (at desc);
create index if not exists activity_log_code_idx on public.activity_log (code);

create or replace function public.box_location(b public.boxes)
returns text language sql stable security definer set search_path = public
as $$
  select case when b.unit_id is null then 'not in a freezer'
    else coalesce((select code from public.units where id = b.unit_id), '?')
         || '-S' || b.shelf || '-R' || b.rack || '-D' || b.drawer || '-B' || b.slot end
$$;

create or replace function public.stamp_row()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  new.updated_by := public.current_actor();
  return new;
end $$;

create or replace function public.log_box()
returns trigger language plpgsql security definer set search_path = public as $$
declare who text := public.current_actor();
begin
  if tg_op = 'INSERT' then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Added box', 'box', new.box_code, public.box_location(new));
    return new;
  elsif tg_op = 'DELETE' then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Deleted box', 'box', old.box_code, public.box_location(old));
    return old;
  end if;
  if (new.unit_id, new.shelf, new.rack, new.drawer, new.slot)
     is distinct from (old.unit_id, old.shelf, old.rack, old.drawer, old.slot) then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Moved box', 'box', new.box_code,
            public.box_location(old) || ' → ' || public.box_location(new));
  end if;
  if (new.box_code, new.label, new.owner, new.project, new.color, new.rows, new.cols, new.notes)
     is distinct from (old.box_code, old.label, old.owner, old.project, old.color, old.rows, old.cols, old.notes) then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Edited box', 'box', new.box_code,
            case when new.box_code <> old.box_code then 'renamed from ' || old.box_code else '' end);
  end if;
  return new;
end $$;

create or replace function public.log_sample()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  who text := public.current_actor();
  ob text; nb text;
begin
  if tg_op = 'INSERT' then
    select box_code into nb from boxes where id = new.box_id;
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Added', 'sample', new.sample_code,
            coalesce(nb, '?') || ' ' || coalesce(new.position, ''));
    return new;
  elsif tg_op = 'DELETE' then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Deleted record', 'sample', old.sample_code, 'was ' || old.status);
    return old;
  end if;
  select box_code into ob from boxes where id = old.box_id;
  select box_code into nb from boxes where id = new.box_id;
  if new.status is distinct from old.status then
    insert into activity_log(actor, action, entity, code, details)
    values (who,
            case when new.status = 'In freezer' then 'Returned to freezer' else new.status end,
            'sample', new.sample_code,
            'was ' || old.status || ' · ' || coalesce(nb, '?') || ' ' || coalesce(new.position, ''));
  end if;
  if (new.box_id, new.position) is distinct from (old.box_id, old.position) then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Moved', 'sample', new.sample_code,
            coalesce(ob, '?') || ' ' || coalesce(old.position, '') || ' → ' ||
            coalesce(nb, '?') || ' ' || coalesce(new.position, ''));
  end if;
  if (new.sample_code, new.project, new.subject_code, new.timepoint, new.sample_type,
      new.aliquot, new.volume_ul, new.date_stored, new.stored_by, new.notes)
     is distinct from
     (old.sample_code, old.project, old.subject_code, old.timepoint, old.sample_type,
      old.aliquot, old.volume_ul, old.date_stored, old.stored_by, old.notes) then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Edited', 'sample', new.sample_code,
            case when new.sample_code <> old.sample_code then 'renamed from ' || old.sample_code else '' end);
  end if;
  return new;
end $$;

drop trigger if exists boxes_stamp on public.boxes;
create trigger boxes_stamp before insert or update on public.boxes
  for each row execute function public.stamp_row();
drop trigger if exists samples_stamp on public.samples;
create trigger samples_stamp before insert or update on public.samples
  for each row execute function public.stamp_row();
drop trigger if exists boxes_log on public.boxes;
create trigger boxes_log after insert or update or delete on public.boxes
  for each row execute function public.log_box();
drop trigger if exists samples_log on public.samples;
create trigger samples_log after insert or update or delete on public.samples
  for each row execute function public.log_sample();

-- ---------------------------------------------------------------------
-- 6. Access rules: only signed-in lab members can see or change anything.
--    The activity log can be read but never edited or deleted from the app.
-- ---------------------------------------------------------------------
alter table public.lab_members  enable row level security;
alter table public.units        enable row level security;
alter table public.boxes        enable row level security;
alter table public.samples      enable row level security;
alter table public.activity_log enable row level security;

drop policy if exists members_all on public.lab_members;
create policy members_all on public.lab_members for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
drop policy if exists members_all on public.units;
create policy members_all on public.units for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
drop policy if exists members_all on public.boxes;
create policy members_all on public.boxes for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
drop policy if exists members_all on public.samples;
create policy members_all on public.samples for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
drop policy if exists members_read on public.activity_log;
create policy members_read on public.activity_log for select to authenticated
  using (public.is_lab_member());

-- Newer Supabase projects don't automatically give the API access to new
-- tables, so grant it explicitly. The row-level rules above still decide
-- who sees what.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.units, public.boxes, public.samples, public.lab_members to authenticated;
grant select on public.activity_log to authenticated;

revoke all on public.activity_log from anon;
revoke insert, update, delete on public.activity_log from authenticated;
grant execute on function public.is_lab_member() to authenticated;

-- ---------------------------------------------------------------------
-- 7. Starting data. EDIT THE EMAIL BELOW before running.
--    Freezer layouts are estimates: change them later in Settings.
-- ---------------------------------------------------------------------
insert into public.lab_members (email) values
  (lower('your.name@ubc.ca'))
on conflict do nothing;

insert into public.units (name, code, shelves, racks_per_shelf, drawers_per_rack, boxes_per_drawer, sort_order) values
  ('-80 °C freezer', 'M80', 3, 4, 4, 8, 1),
  ('-20 °C freezer', 'M20', 3, 4, 4, 8, 2),
  ('4 °C fridge',    'F4',  3, 4, 4, 8, 3)
on conflict (name) do nothing;
