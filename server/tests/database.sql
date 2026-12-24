-- Runs against an empty Postgres database (see .github/workflows/app.yml).
\set ON_ERROR_STOP on
create role anon; create role authenticated; create role service_role bypassrls;
create schema auth; create table auth.users (id uuid primary key);
\i :migration
insert into auth.users values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
grant usage on schema public to anon, authenticated, service_role;
set role service_role;
do $$
declare u uuid := '11111111-1111-4111-8111-111111111111'; v uuid := '22222222-2222-4222-8222-222222222222'; a uuid; b uuid;
begin
  a := public.ai_begin(u, '2026-12', 'coach', 2); b := public.ai_begin(u, '2026-12', 'coach', 2);
  assert a is not null and b is not null, 'two uses allowed';
  assert public.ai_begin(u, '2026-12', 'coach', 2) is null, 'third use blocked';
  assert public.ai_begin(u, '2027-01', 'coach', 2) is not null, 'new month starts fresh';
  assert public.ai_begin(v, '2026-12', 'coach', 2) is not null, 'users are counted apart';
  perform public.ai_refund(b); perform public.ai_refund(b);
  assert (select used from public.ai_usage where user_id = u and period = '2026-12') = 1, 'refund counts once';
  assert not public.ai_continue(u, b, 8), 'a refunded request is closed';
  assert not public.ai_continue(v, a, 8), 'another user cannot continue it';
  assert public.ai_continue(u, a, 3) and public.ai_continue(u, a, 3) and not public.ai_continue(u, a, 3), 'turn limit holds';
  perform public.ai_add_spend('free', 5); perform public.ai_add_spend('free', 7);
  assert (select micros from public.ai_spend) = 12, 'spend adds up';
end $$;
reset role;
set role authenticated;
do $$ begin
  begin perform 1 from public.ai_usage; assert false, 'app users can read usage';
  exception when insufficient_privilege then null; end;
  begin perform public.ai_refund(gen_random_uuid()); assert false, 'app users can call ai_refund';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
delete from auth.users where id = '11111111-1111-4111-8111-111111111111';
do $$ begin assert (select count(*) from public.ai_requests) = 1, 'deleting an account removes its records'; end $$;
\echo database tests passed
