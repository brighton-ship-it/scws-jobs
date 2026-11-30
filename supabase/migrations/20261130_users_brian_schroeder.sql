-- Brian Schroeder is already on the roster as bschroeder@scwellservice.com
-- (scripts/seed-team.ts and supabase/migrations/20250206_create_team_members.sql).
-- public.users.id must be an auth.users id, so this only copies that login
-- into public.users. It does not create a password, an invite, or a login.
-- If Auth has no user with this email, nothing is inserted and Mike's task
-- stays unassigned with his name on the title.
--
-- This file does NOT run on Vercel deploy. Apply it in the Supabase SQL Editor.
-- Undo: DELETE FROM public.users WHERE lower(email) = 'bschroeder@scwellservice.com';

INSERT INTO public.users (id, email, name, role, phone)
SELECT au.id, au.email, 'Brian Schroeder', 'admin', '(760) 440-8520'
FROM auth.users au
WHERE lower(au.email) = 'bschroeder@scwellservice.com'
  AND NOT EXISTS (
    SELECT 1 FROM public.users u WHERE lower(u.email) = lower(au.email)
  )
ON CONFLICT (id) DO NOTHING;
