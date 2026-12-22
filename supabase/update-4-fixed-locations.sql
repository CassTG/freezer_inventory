-- =====================================================================
-- Update 4: a fixed list of reagent locations
-- Run once in Supabase: SQL Editor → New query → paste all → Run.
-- Needs updates 2 and 3 to have been run already. Nothing needs editing.
-- It only adds a table: existing reagents keep the location they have.
-- Safe to run again.
-- =====================================================================
begin;

create table if not exists public.storage_places (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (name = btrim(name) and name ~ '[[:alnum:]]'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  text
);
-- "Shelf 1", "shelf-1" and "SHELF 1" count as the same place
create unique index if not exists storage_places_one_name
  on public.storage_places (lower(regexp_replace(name, '[^[:alnum:]]+', '', 'g')));

-- Renaming a place renames it on every reagent kept there.
-- A place can't be deleted while reagents that aren't finished are in it.
create or replace function public.storage_place_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare who text := public.current_actor(); n int;
begin
  if tg_op = 'DELETE' then
    select count(*) into n from reagents where location = old.name and status <> 'Finished';
    if n > 0 then raise exception '% reagent(s) are still kept in "%". Move them first.', n, old.name; end if;
    insert into activity_log(actor, action, entity, details) values (who, 'Deleted location', 'location', old.name);
    return old;
  elsif tg_op = 'INSERT' then
    insert into activity_log(actor, action, entity, details) values (who, 'Added location', 'location', new.name);
  elsif new.name <> old.name then
    insert into activity_log(actor, action, entity, details) values (who, 'Renamed location', 'location', old.name || ' → ' || new.name);
    update reagents set location = new.name where location = old.name;
  end if;
  return new;
end $$;

drop trigger if exists storage_places_stamp on public.storage_places;
create trigger storage_places_stamp before insert or update on public.storage_places
  for each row execute function public.stamp_row();
drop trigger if exists storage_places_changed on public.storage_places;
create trigger storage_places_changed after insert or update or delete on public.storage_places
  for each row execute function public.storage_place_changed();

alter table public.storage_places enable row level security;
drop policy if exists members_all on public.storage_places;
create policy members_all on public.storage_places for all to authenticated
  using (public.is_lab_member()) with check (public.is_lab_member());
revoke all on public.storage_places from anon;
grant select, insert, update, delete on public.storage_places to authenticated;

commit;
notify pgrst, 'reload schema';
