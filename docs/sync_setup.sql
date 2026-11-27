-- ─────────────────────────────────────────────────────────────────────────────
-- Syrax — multi-device sync setup (run ONCE in your Supabase project)
--
--   Supabase Dashboard → SQL Editor → New query → paste this → Run
--
-- Creates the single per-user row that holds a conversation, locked down with
-- Row Level Security: a signed-in user can ONLY ever read or write their own
-- row — the public anon key alone grants nobody access to anyone's chat.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists public.syrax_state (
  user_id    uuid primary key default auth.uid(),
  chat       jsonb       not null default '[]'::jsonb,
  api_key    text,                       -- only written when the opt-in toggle is on
  updated_at timestamptz not null default now()
);

alter table public.syrax_state enable row level security;

-- idempotent re-runs (safe to press Run twice)
drop policy if exists "read own row"   on public.syrax_state;
drop policy if exists "insert own row" on public.syrax_state;
drop policy if exists "update own row" on public.syrax_state;

create policy "read own row"
  on public.syrax_state for select
  using (auth.uid() = user_id);

create policy "insert own row"
  on public.syrax_state for insert
  with check (auth.uid() = user_id);

create policy "update own row"
  on public.syrax_state for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
