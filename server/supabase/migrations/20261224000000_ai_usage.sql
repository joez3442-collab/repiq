-- Usage limits, subscription status and spending caps for the AI server.
-- Only the server (service_role) can touch any of this.

create table public.subscriptions (
  user_id uuid primary key references auth.users (id) on delete cascade,
  pro_until timestamptz,
  updated_at timestamptz not null default now()
);

create table public.ai_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  period text not null,
  bucket text not null,
  used int not null default 0,
  primary key (user_id, period, bucket)
);

create table public.ai_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  period text not null,
  bucket text not null,
  turns int not null default 1,
  refunded boolean not null default false,
  created_at timestamptz not null default now()
);
create index ai_requests_user_idx on public.ai_requests (user_id, created_at);

create table public.ai_spend (
  day date not null,
  tier text not null check (tier in ('free', 'pro')),
  micros bigint not null default 0,
  primary key (day, tier)
);

alter table public.subscriptions enable row level security;
alter table public.ai_usage enable row level security;
alter table public.ai_requests enable row level security;
alter table public.ai_spend enable row level security;
revoke all on public.subscriptions, public.ai_usage, public.ai_requests, public.ai_spend from anon, authenticated;
grant all on public.subscriptions, public.ai_usage, public.ai_requests, public.ai_spend to service_role;

-- Counts one use. Returns the request id, or null when the limit is reached.
create function public.ai_begin(p_user uuid, p_period text, p_bucket text, p_limit int)
returns uuid language plpgsql set search_path = '' as $$
declare rid uuid;
begin
  if p_limit < 1 then return null; end if;
  insert into public.ai_usage as u (user_id, period, bucket, used)
  values (p_user, p_period, p_bucket, 1)
  on conflict (user_id, period, bucket) do update set used = u.used + 1 where u.used < p_limit;
  if not found then return null; end if;
  insert into public.ai_requests (user_id, period, bucket) values (p_user, p_period, p_bucket) returning id into rid;
  return rid;
end $$;

-- Lets a coach reply continue after the app ran a tool, without counting a new use.
create function public.ai_continue(p_user uuid, p_request uuid, p_max_turns int)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.ai_requests set turns = turns + 1
  where id = p_request and user_id = p_user and not refunded
    and turns < p_max_turns and created_at > now() - interval '15 minutes';
  return found;
end $$;

-- Gives the use back when the AI failed. Safe to call twice.
create function public.ai_refund(p_request uuid)
returns void language plpgsql set search_path = '' as $$
declare r public.ai_requests;
begin
  update public.ai_requests set refunded = true where id = p_request and not refunded returning * into r;
  if not found then return; end if;
  update public.ai_usage set used = greatest(used - 1, 0)
  where user_id = r.user_id and period = r.period and bucket = r.bucket;
end $$;

create function public.ai_add_spend(p_tier text, p_micros bigint)
returns void language sql set search_path = '' as $$
  insert into public.ai_spend as s (day, tier, micros)
  values ((now() at time zone 'utc')::date, p_tier, p_micros)
  on conflict (day, tier) do update set micros = s.micros + excluded.micros;
$$;

revoke execute on function public.ai_begin(uuid, text, text, int), public.ai_continue(uuid, uuid, int),
  public.ai_refund(uuid), public.ai_add_spend(text, bigint) from public, anon, authenticated;
grant execute on function public.ai_begin(uuid, text, text, int), public.ai_continue(uuid, uuid, int),
  public.ai_refund(uuid), public.ai_add_spend(text, bigint) to service_role;
