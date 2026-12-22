-- =====================================================================
-- Update 2: reagents & antibodies, cell bank, and the cell dewar
-- Run once in Supabase: SQL Editor → New query → paste all → Run.
-- Needs setup.sql to have been run already. Nothing needs editing.
-- It only adds things: existing boxes, samples and history are untouched.
-- Safe to run again.
-- =====================================================================
begin;

-- ---------- 1. Dewar support ----------
-- A dewar is a unit with 1 "shelf" and 1 box per row, so its location codes
-- are shorter: DW-R2-B3 = dewar, rack 2, box 3.
alter table public.units add column if not exists kind text not null default 'freezer';

insert into public.units (name, code, shelves, racks_per_shelf, drawers_per_rack, boxes_per_drawer, sort_order, kind)
select 'Cell dewar', 'DW', 1, 4, 10, 1, 10, 'dewar'
where not exists (select 1 from public.units where name ilike '%dewar%' or code = 'DW');

create or replace function public.box_location(b public.boxes)
returns text language sql stable security definer set search_path = public
as $$
  select case when b.unit_id is null then 'not in a freezer' else coalesce((
    select case when u.kind = 'dewar' and u.shelves = 1 and u.boxes_per_drawer = 1
      then u.code || '-R' || b.rack || '-B' || b.drawer
      else u.code || '-S' || b.shelf || '-R' || b.rack || '-D' || b.drawer || '-B' || b.slot end
    from public.units u where u.id = b.unit_id), '?') end
$$;

-- ---------- 2. Reagents and antibodies (one row per bottle / lot) ----------
create table if not exists public.reagents (
  id             uuid primary key default gen_random_uuid(),
  reagent_code   text not null unique,
  name           text not null,
  kind           text not null default 'Chemical',
  form           text,
  supplier       text,
  catalog_no     text,
  lot_no         text,
  storage        text,
  location       text,
  amount         text,
  status         text not null default 'In stock'
                 check (status in ('In stock','Running low','Ordered','Finished')),
  date_received  date,
  date_opened    date,
  expiry_date    date,
  hazards        text,
  used_in        text,
  owner          text,
  target         text,
  host           text,
  clonality      text,
  conjugate      text,
  dilution       text,
  validated_in   text,
  notes          text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  updated_by     text
);

-- ---------- 3. Cell bank (one row per freeze-down; vials are samples) ----------
create table if not exists public.cell_batches (
  id              uuid primary key default gen_random_uuid(),
  batch_code      text not null unique,
  cell_line       text not null,
  passage         int check (passage >= 0),
  frozen_on       date,
  frozen_by       text,
  cells_per_vial  text,
  medium          text,
  source          text,
  myco_result     text not null default 'Not tested'
                  check (myco_result in ('Not tested','Negative','Positive')),
  myco_tested_on  date,
  notes           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  updated_by      text
);
alter table public.samples add column if not exists cell_batch_id uuid
  references public.cell_batches(id) on delete restrict;
create index if not exists samples_cell_batch_idx on public.samples (cell_batch_id);

-- ---------- 4. Automatic history ----------
create or replace function public.log_stock()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  who text := public.current_actor();
  n jsonb := case when tg_op = 'DELETE' then null else to_jsonb(new) end;
  o jsonb := case when tg_op = 'INSERT' then null else to_jsonb(old) end;
  ent text := case tg_table_name when 'reagents' then 'reagent' else 'cell batch' end;
  key text := case tg_table_name when 'reagents' then 'reagent_code' else 'batch_code' end;
  lbl text := case tg_table_name when 'reagents' then 'name' else 'cell_line' end;
  changed text;
begin
  if tg_op = 'INSERT' then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Added ' || ent, ent, n ->> key, n ->> lbl);
    return new;
  elsif tg_op = 'DELETE' then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Deleted ' || ent, ent, o ->> key, o ->> lbl);
    return old;
  end if;
  select string_agg(replace(k, '_', ' ') || ': ' || coalesce(o ->> k, '(blank)') || ' → ' || coalesce(n ->> k, '(blank)'), '; ' order by k)
    into changed
    from jsonb_object_keys(n) k
    where k not in ('updated_at', 'updated_by') and (n -> k) is distinct from (o -> k);
  if changed is not null then
    insert into activity_log(actor, action, entity, code, details)
    values (who, 'Edited ' || ent, ent, n ->> key, (n ->> lbl) || ' · ' || changed);
  end if;
  return new;
end $$;

drop trigger if exists reagents_stamp on public.reagents;
create trigger reagents_stamp before insert or update on public.reagents
  for each row execute function public.stamp_row();
drop trigger if exists reagents_log on public.reagents;
create trigger reagents_log after insert or update or delete on public.reagents
  for each row execute function public.log_stock();
drop trigger if exists cell_batches_stamp on public.cell_batches;
create trigger cell_batches_stamp before insert or update on public.cell_batches
  for each row execute function public.stamp_row();
drop trigger if exists cell_batches_log on public.cell_batches;
create trigger cell_batches_log after insert or update or delete on public.cell_batches
  for each row execute function public.log_stock();

-- ---------- 5. Access: signed-in lab members only ----------
alter table public.reagents     enable row level security;
alter table public.cell_batches enable row level security;
drop policy if exists members_all on public.reagents;
create policy members_all on public.reagents for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
drop policy if exists members_all on public.cell_batches;
create policy members_all on public.cell_batches for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
revoke all on public.reagents, public.cell_batches from anon;
grant select, insert, update, delete on public.reagents, public.cell_batches to authenticated;

commit;
notify pgrst, 'reload schema';
