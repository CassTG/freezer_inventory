-- =====================================================================
-- Update 3: extra reagent and antibody details that help new lab members
-- Run once in Supabase: SQL Editor → New query → paste all → Run.
-- Needs update 2 to have been run already. Nothing needs editing.
-- It only adds empty columns: existing records are untouched.
-- Safe to run again.
-- =====================================================================
alter table public.reagents
  add column if not exists how_to_use  text,
  add column if not exists recipe_ref  text,
  add column if not exists product_url text,
  add column if not exists ab_role     text,
  add column if not exists wb_dilution text,
  add column if not exists if_dilution text,
  add column if not exists diluent     text,
  add column if not exists band_kda    text,
  add column if not exists rrid        text;

notify pgrst, 'reload schema';
