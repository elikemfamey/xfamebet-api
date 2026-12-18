-- XfameBet Supabase bootstrap: available repo migrations in filename order.
-- WARNING: core schema migrations are absent from this checkout. Recover baseline schema before using on an empty project.
-- Seeded staff credentials are defined in src/db/seed.ts, not inserted here because passwords must be bcrypt-hashed.


-- BEGIN MIGRATION: 20261122_flutterwave_ngn.sql
begin;

create table if not exists public.flutterwave_deposit_intents (
  reference uuid primary key,
  user_id uuid not null references public.users(id),
  amount numeric(14, 2) not null check (amount > 0),
  transaction_id text unique,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

alter table public.flutterwave_deposit_intents enable row level security;
revoke all on public.flutterwave_deposit_intents from public, anon, authenticated;
grant select, insert on public.flutterwave_deposit_intents to service_role;

create or replace function public.finalize_flutterwave_ngn_deposit(
  p_reference uuid, p_transaction_id text, p_amount numeric
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  payment public.flutterwave_deposit_intents%rowtype;
  wallet public.wallets%rowtype;
  rate numeric;
  payment_metadata jsonb;
begin
  select * into payment from public.flutterwave_deposit_intents
    where reference = p_reference for update;
  if not found or p_amount is distinct from payment.amount then
    raise exception 'Flutterwave deposit amount or reference does not match';
  end if;
  if p_transaction_id is null or p_transaction_id !~ '^[1-9][0-9]{0,17}$' then
    raise exception 'Invalid Flutterwave transaction ID';
  end if;
  if payment.completed_at is not null then
    if payment.transaction_id is distinct from p_transaction_id then
      raise exception 'Flutterwave reference already completed with another transaction';
    end if;
    return jsonb_build_object('credited', false);
  end if;

  select * into wallet from public.wallets where user_id = payment.user_id for update;
  if not found or wallet.frozen or not exists (
    select 1 from public.users where id = payment.user_id and country = 'NG' and account_status = 'active'
  ) then
    raise exception 'Wallet is unavailable for this deposit';
  end if;
  if wallet.currency is distinct from 'NGN' and (
    coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
    or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
  ) then
    raise exception 'An NGN wallet is required for this deposit';
  end if;

  select usd_rate into rate from public.currency_exchange_rates where currency = 'NGN';
  payment_metadata := jsonb_strip_nulls(jsonb_build_object(
    'flutterwave_transaction_id', p_transaction_id,
    'wallet_currency', 'NGN',
    'usd_rate', rate,
    'usd_equivalent', round(payment.amount * rate, 2)
  ));
  update public.flutterwave_deposit_intents set transaction_id = p_transaction_id, completed_at = now()
    where reference = p_reference;
  insert into public.deposit_requests (user_id, amount, currency, payment_provider, reference, status, reviewed_at, metadata)
    values (payment.user_id, payment.amount, 'NGN', 'flutterwave', p_reference::text, 'completed', now(), payment_metadata);
  insert into public.transactions (user_id, wallet_id, type, amount, currency, status, payment_provider, reference, description, metadata)
    values (payment.user_id, wallet.id, 'deposit', payment.amount, 'NGN', 'completed', 'flutterwave',
      p_reference::text, 'Flutterwave NGN deposit', payment_metadata);
  update public.wallets set balance = balance + payment.amount, currency = 'NGN', currency_locked = true, updated_at = now()
    where id = wallet.id;

  return jsonb_build_object('credited', true, 'balance', wallet.balance + payment.amount);
end;
$$;

revoke execute on function public.finalize_flutterwave_ngn_deposit(uuid, text, numeric) from public, anon, authenticated;
grant execute on function public.finalize_flutterwave_ngn_deposit(uuid, text, numeric) to service_role;

commit;
-- END MIGRATION: 20261122_flutterwave_ngn.sql

-- BEGIN MIGRATION: 20261126_staging_simulation_auto_stake.sql
-- Apply to the isolated staging database used for simulation settlement tests.
begin;

create or replace function public.place_staging_simulation_stake(p_match_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_match simulated_matches%rowtype;
  v_wallet wallets%rowtype;
  v_event_id text := 'sim:' || p_match_id::text;
  v_home integer;
  v_away integer;
  v_selection text;
  v_odds numeric;
  v_stake numeric;
  v_bet_id uuid;
  v_code text;
  v_balance numeric;
begin
  select * into v_match from simulated_matches where id = p_match_id for update;
  if not found or v_match.status <> 'scheduled' or v_match.started_at is not null
      or v_match.is_scripted is distinct from true or v_match.is_admin_created is distinct from true then
    raise exception 'A scheduled scripted match is required';
  end if;

  if not exists (select 1 from users where id = p_user_id
      and lower(email) = 'admin@xfamebet.com' and role = 'super_admin') then
    raise exception 'Designated staging super-admin not found';
  end if;

  select * into v_wallet from wallets where user_id = p_user_id for update;
  if not found or v_wallet.currency is distinct from 'GHS'
      or v_wallet.withdrawal_frozen is distinct from true or v_wallet.frozen is true then
    raise exception 'An active GHS wallet with withdrawals frozen is required';
  end if;

  if exists (select 1 from transactions where user_id = p_user_id and type = 'bet_stake'
      and metadata->>'staging_simulation_id' = p_match_id::text) then
    return jsonb_build_object('status', 'already_staked');
  end if;

  select count(*) filter (where event->>'team' = 'home'),
         count(*) filter (where event->>'team' = 'away')
    into v_home, v_away
    from jsonb_array_elements(coalesce(v_match.script_events::jsonb, '[]'::jsonb)) as events(event)
    where event->>'type' = 'goal'
      and (event->>'minute')::integer between 1 and v_match.duration_minutes;
  v_selection := coalesce(v_match.declared_result::text,
    case when v_home > v_away then 'home' when v_away > v_home then 'away' else 'draw' end);

  select odds_value into v_odds from odds_feed
    where event_id = v_event_id and market_type = 'match_winner' and selection = v_selection
      and status = 'active' and source = 'simulation';
  if v_odds is null or v_odds <= 1 then
    raise exception 'Active match winner odds are required';
  end if;

  v_stake := 500 + floor(random() * 1501);
  if v_wallet.balance < v_stake then
    raise exception 'Insufficient staging wallet balance for the sampled stake';
  end if;

  v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
  insert into bets (user_id, event_id, odds, stake, potential_payout, payout, status, bet_type, use_bonus, share_code)
    values (p_user_id, v_event_id, v_odds, v_stake, round(v_stake * v_odds, 2), 0, 'pending', 'single', false, v_code)
    returning id into v_bet_id;
  insert into bet_selections (bet_id, event_id, event_name, market_type, selection, odds)
    values (v_bet_id, v_event_id, v_match.team_a || ' vs ' || v_match.team_b, 'match_winner', v_selection, v_odds);
  insert into odds_snapshots (bet_id, event_id, market_type, selection, odds_value, source, captured_at)
    values (v_bet_id, v_event_id, 'match_winner', v_selection, v_odds, 'internal', now());
  update wallets set balance = balance - v_stake, updated_at = now()
    where id = v_wallet.id returning balance into v_balance;
  insert into transactions (user_id, wallet_id, type, amount, currency, status, description, metadata)
    values (p_user_id, v_wallet.id, 'bet_stake', -v_stake, 'GHS', 'completed', 'Staging simulation test stake',
      jsonb_build_object('staging_simulation_id', p_match_id, 'bet_id', v_bet_id));

  return jsonb_build_object('status', 'placed', 'stake', v_stake, 'selection', v_selection, 'balance', v_balance);
end;
$$;

revoke all on function public.place_staging_simulation_stake(uuid, uuid) from public, anon, authenticated;
grant execute on function public.place_staging_simulation_stake(uuid, uuid) to service_role;

commit;
-- END MIGRATION: 20261126_staging_simulation_auto_stake.sql

-- BEGIN MIGRATION: 20261126_z_remove_staging_simulation_auto_stake.sql
drop function if exists public.place_staging_simulation_stake(uuid, uuid);
-- END MIGRATION: 20261126_z_remove_staging_simulation_auto_stake.sql

-- BEGIN MIGRATION: 20261129_ghana_deposit_providers.sql
begin;

create table if not exists public.ghana_deposit_settings (
  singleton boolean primary key default true check (singleton),
  active_provider text check (active_provider in ('moolre', 'paystack')),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.users(id)
);
insert into public.ghana_deposit_settings (active_provider) values ('moolre') on conflict do nothing;

create table if not exists public.ghana_deposit_provider_changes (
  id bigint generated always as identity primary key,
  previous_provider text,
  active_provider text,
  admin_id uuid not null references public.users(id),
  created_at timestamptz not null default now()
);

alter table public.deposit_requests
  add column if not exists ghana_idempotency_key uuid,
  add column if not exists ghana_checkout_url text,
  add column if not exists ghana_attempted_at timestamptz,
  add column if not exists paystack_transaction_id text,
  add column if not exists ghana_checked_at timestamptz;

create unique index if not exists ghana_deposit_attempt_unique
  on public.deposit_requests (user_id, ghana_idempotency_key) where ghana_idempotency_key is not null;
create unique index if not exists ghana_new_deposit_reference_unique
  on public.deposit_requests (payment_provider, reference) where ghana_idempotency_key is not null;
create unique index if not exists paystack_transaction_unique
  on public.deposit_requests (paystack_transaction_id) where paystack_transaction_id is not null;
create unique index if not exists paystack_deposit_ledger_unique
  on public.transactions ((metadata->>'paystack_deposit_id'))
  where metadata ? 'paystack_deposit_id';
create index if not exists ghana_pending_reconciliation
  on public.deposit_requests (payment_provider, ghana_checked_at nulls first, created_at)
  where payment_provider in ('paystack', 'moolre') and status = 'pending';

create table if not exists public.paystack_deposit_webhooks (
  reference text not null,
  transaction_id text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (reference, transaction_id)
);
create table if not exists public.ghana_deposit_settlements (
  deposit_id uuid primary key references public.deposit_requests(id),
  provider text not null check (provider in ('moolre', 'paystack')),
  transaction_id text not null,
  amount numeric not null,
  settled_at timestamptz not null default now(),
  unique (provider, transaction_id)
);

alter table public.ghana_deposit_settings enable row level security;
alter table public.ghana_deposit_provider_changes enable row level security;
alter table public.paystack_deposit_webhooks enable row level security;
alter table public.ghana_deposit_settlements enable row level security;
revoke all on public.ghana_deposit_settings, public.ghana_deposit_provider_changes,
  public.paystack_deposit_webhooks, public.ghana_deposit_settlements from public, anon, authenticated;
grant select on public.ghana_deposit_settings to service_role;
grant select, insert, update on public.paystack_deposit_webhooks to service_role;

create or replace function public.set_ghana_deposit_provider(p_provider text, p_admin_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  settings public.ghana_deposit_settings%rowtype;
begin
  if not exists (select 1 from public.users where id = p_admin_id and role = 'super_admin' and account_status = 'active') then
    raise exception 'Super-admin access is required';
  end if;
  select * into strict settings from public.ghana_deposit_settings where singleton for update;
  if settings.active_provider is distinct from p_provider then
    insert into public.ghana_deposit_provider_changes (previous_provider, active_provider, admin_id)
      values (settings.active_provider, p_provider, p_admin_id);
    update public.ghana_deposit_settings set active_provider = p_provider, updated_at = now(), updated_by = p_admin_id
      where singleton returning * into settings;
  end if;
  return to_jsonb(settings);
end;
$$;

create or replace function public.prepare_ghana_deposit(
  p_user_id uuid, p_provider text, p_key uuid, p_reference text, p_amount numeric,
  p_account_number text, p_metadata jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  active text;
begin
  if p_provider is null or p_provider not in ('moolre', 'paystack') or p_key is null
      or p_amount is null or p_amount < 150 or p_amount > 100000 or p_amount <> round(p_amount, 2) then
    raise exception 'Invalid Ghana deposit request';
  end if;
  select active_provider into strict active from public.ghana_deposit_settings where singleton for share;
  select * into wallet from public.wallets where user_id = p_user_id for update;
  if not found or wallet.frozen or not exists (
    select 1 from public.users where id = p_user_id and country = 'GH' and account_status = 'active'
  ) then
    raise exception 'Wallet is unavailable for this deposit';
  end if;
  if wallet.currency is distinct from 'GHS' and (
    coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
    or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
  ) then
    raise exception 'A GHS wallet is required for this deposit';
  end if;

  select * into payment from public.deposit_requests where user_id = p_user_id and ghana_idempotency_key = p_key;
  if found then
    if payment.payment_provider is distinct from p_provider or payment.amount is distinct from p_amount
      or payment.account_number is distinct from p_account_number
      or not (coalesce(payment.metadata, '{}'::jsonb) @> p_metadata) then
      raise exception 'Deposit retry details do not match the original request';
    end if;
    return jsonb_build_object('created', false, 'deposit', to_jsonb(payment));
  end if;
  if active is distinct from p_provider then raise exception 'This deposit provider is currently unavailable'; end if;

  insert into public.deposit_requests
    (user_id, payment_provider, ghana_idempotency_key, reference, amount, currency, status, account_number, metadata)
  values (p_user_id, p_provider, p_key, p_reference, p_amount, 'GHS', 'pending', p_account_number, p_metadata)
  returning * into payment;
  return jsonb_build_object('created', true, 'deposit', to_jsonb(payment));
end;
$$;

create or replace function public.finalize_paystack_ghana_deposit(
  p_reference text, p_transaction_id text, p_amount_minor integer, p_domain text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  details jsonb;
  rate numeric;
begin
  select * into payment from public.deposit_requests where payment_provider = 'paystack'
    and ghana_idempotency_key is not null and reference = p_reference for update;
  if not found or payment.currency is distinct from 'GHS' or payment.amount * 100 is distinct from p_amount_minor::numeric
    or payment.metadata->>'paystack_domain' is distinct from p_domain
    or p_transaction_id is null or p_transaction_id !~ '^[1-9][0-9]{0,19}$' then
    raise exception 'Paystack deposit details do not match';
  end if;
  if payment.status = 'completed' then
    if payment.paystack_transaction_id is distinct from p_transaction_id then raise exception 'Paystack transaction does not match'; end if;
    return jsonb_build_object('credited', false);
  end if;
  if payment.status <> 'pending' then raise exception 'Paystack deposit is not pending'; end if;
  select * into wallet from public.wallets where user_id = payment.user_id for update;
  if not found or wallet.frozen or not exists (
    select 1 from public.users where id = payment.user_id and country = 'GH' and account_status = 'active'
  ) then raise exception 'Wallet is unavailable for this deposit'; end if;
  if wallet.currency is distinct from 'GHS' and (
    coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
    or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
  ) then raise exception 'A GHS wallet is required for this deposit'; end if;

  select usd_rate into rate from public.currency_exchange_rates where currency = 'GHS';
  details := jsonb_strip_nulls(jsonb_build_object('paystack_deposit_id', payment.id,
    'paystack_transaction_id', p_transaction_id, 'wallet_currency', 'GHS',
    'usd_rate', rate, 'usd_equivalent', round(payment.amount * rate, 2)));
  update public.deposit_requests set status = 'completed', reviewed_at = now(),
    paystack_transaction_id = p_transaction_id, metadata = coalesce(payment.metadata, '{}'::jsonb) || details
    where id = payment.id;
  insert into public.transactions (user_id, wallet_id, type, amount, currency, status, payment_provider, reference, description, metadata)
    values (payment.user_id, wallet.id, 'deposit', payment.amount, 'GHS', 'completed', 'paystack',
      payment.reference, 'Paystack GHS deposit', details);
  update public.wallets set balance = coalesce(wallet.balance, 0) + payment.amount,
    currency = 'GHS', currency_locked = true, updated_at = now() where id = wallet.id;
  insert into public.ghana_deposit_settlements (deposit_id, provider, transaction_id, amount)
    values (payment.id, 'paystack', p_transaction_id, payment.amount);
  return jsonb_build_object('credited', true, 'balance', coalesce(wallet.balance, 0) + payment.amount);
end;
$$;

create or replace function public.finalize_verified_moolre_ghana_deposit(
  p_deposit_id uuid, p_transaction_id text, p_provider_payload jsonb
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  result jsonb;
begin
  select * into payment from public.deposit_requests where id = p_deposit_id and payment_provider = 'moolre' for update;
  if not found then raise exception 'Moolre deposit not found'; end if;
  if payment.ghana_idempotency_key is not null and payment.status = 'pending' then
    select * into wallet from public.wallets where user_id = payment.user_id for update;
    if not found or wallet.frozen or payment.currency is distinct from 'GHS' or not exists (
      select 1 from public.users where id = payment.user_id and country = 'GH' and account_status = 'active'
    ) then raise exception 'Wallet is unavailable for this deposit'; end if;
    if wallet.currency is distinct from 'GHS' and (
      coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
      or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
    ) then raise exception 'A GHS wallet is required for this deposit'; end if;
  end if;

  select to_jsonb(public.finalize_moolre_deposit(p_deposit_id, p_transaction_id, p_provider_payload)) into result;
  if payment.ghana_idempotency_key is not null and payment.status = 'pending'
    and exists (select 1 from public.deposit_requests where id = payment.id and status = 'completed') then
    update public.wallets set currency = 'GHS', currency_locked = true, updated_at = now() where id = wallet.id;
    insert into public.ghana_deposit_settlements (deposit_id, provider, transaction_id, amount)
      values (payment.id, 'moolre', p_transaction_id, payment.amount);
  end if;
  return result;
end;
$$;

revoke all on function public.set_ghana_deposit_provider(text, uuid),
  public.prepare_ghana_deposit(uuid, text, uuid, text, numeric, text, jsonb),
  public.finalize_paystack_ghana_deposit(text, text, integer, text),
  public.finalize_verified_moolre_ghana_deposit(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.set_ghana_deposit_provider(text, uuid),
  public.prepare_ghana_deposit(uuid, text, uuid, text, numeric, text, jsonb),
  public.finalize_paystack_ghana_deposit(text, text, integer, text),
  public.finalize_verified_moolre_ghana_deposit(uuid, text, jsonb) to service_role;

commit;
-- END MIGRATION: 20261129_ghana_deposit_providers.sql

-- BEGIN MIGRATION: 20261129_ghana_deposit_providers_enum_fix.sql
begin;

-- Keep the RPC signature while converting the validated provider for the enum column.
create or replace function public.prepare_ghana_deposit(
  p_user_id uuid, p_provider text, p_key uuid, p_reference text, p_amount numeric,
  p_account_number text, p_metadata jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  active text;
begin
  if p_provider is null or p_provider not in ('moolre', 'paystack') or p_key is null
      or p_amount is null or p_amount < 150 or p_amount > 100000 or p_amount <> round(p_amount, 2) then
    raise exception 'Invalid Ghana deposit request';
  end if;
  select active_provider into strict active from public.ghana_deposit_settings where singleton for share;
  select * into wallet from public.wallets where user_id = p_user_id for update;
  if not found or wallet.frozen or not exists (
    select 1 from public.users where id = p_user_id and country = 'GH' and account_status = 'active'
  ) then
    raise exception 'Wallet is unavailable for this deposit';
  end if;
  if wallet.currency is distinct from 'GHS' and (
    coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
    or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
  ) then
    raise exception 'A GHS wallet is required for this deposit';
  end if;

  select * into payment from public.deposit_requests where user_id = p_user_id and ghana_idempotency_key = p_key;
  if found then
    if payment.payment_provider::text is distinct from p_provider or payment.amount is distinct from p_amount
      or payment.account_number is distinct from p_account_number
      or not (coalesce(payment.metadata, '{}'::jsonb) @> p_metadata) then
      raise exception 'Deposit retry details do not match the original request';
    end if;
    return jsonb_build_object('created', false, 'deposit', to_jsonb(payment));
  end if;
  if active is distinct from p_provider then raise exception 'This deposit provider is currently unavailable'; end if;

  insert into public.deposit_requests
    (user_id, payment_provider, ghana_idempotency_key, reference, amount, currency, status, account_number, metadata)
  values (p_user_id, p_provider::public.payment_provider, p_key, p_reference, p_amount, 'GHS', 'pending', p_account_number, p_metadata)
  returning * into payment;
  return jsonb_build_object('created', true, 'deposit', to_jsonb(payment));
end;
$$;

commit;
-- END MIGRATION: 20261129_ghana_deposit_providers_enum_fix.sql

-- BEGIN MIGRATION: 20261130_affiliate_deposit_totals.sql
begin;

create or replace function public.affiliate_deposit_totals(
  p_affiliate_id uuid, p_referral_ids uuid[] default null
)
returns jsonb
language sql stable
set search_path = ''
as $$
  with totals as (
    select referral.id, coalesce(sum(coalesce(
      case when deposit.metadata->>'usd_equivalent' ~ '^[0-9]+([.][0-9]+)?$'
        then (deposit.metadata->>'usd_equivalent')::numeric end,
      round(deposit.amount::numeric * coalesce(
        case when deposit.metadata->>'usd_rate' ~ '^[0-9]+([.][0-9]+)?$'
          then nullif((deposit.metadata->>'usd_rate')::numeric, 0) end,
        nullif(rate.usd_rate::numeric, 0),
        case deposit.currency::text
          when 'GHS' then 0.1::numeric
          when 'NGN' then 0.001::numeric
          when 'KES' then 1::numeric / 130
          when 'ZAR' then 1::numeric / 18.5
          when 'USD' then 1::numeric
          when 'USDT' then 1::numeric
        end
      ), 2)
    )), 0) as deposit_total
    from public.affiliate_referrals referral
    left join public.deposit_requests deposit
      on deposit.user_id = referral.referred_user_id
      and deposit.status in ('approved', 'completed')
    left join public.currency_exchange_rates rate on rate.currency::text = deposit.currency::text
    where referral.affiliate_id = p_affiliate_id
      and (p_referral_ids is null or referral.id = any(p_referral_ids))
    group by referral.id
  )
  select jsonb_build_object(
    'total', coalesce(sum(deposit_total), 0),
    'by_referral', coalesce(
      jsonb_object_agg(id, deposit_total) filter (where p_referral_ids is not null),
      '{}'::jsonb
    )
  )
  from totals;
$$;

revoke all on function public.affiliate_deposit_totals(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.affiliate_deposit_totals(uuid, uuid[]) to service_role;

commit;
-- END MIGRATION: 20261130_affiliate_deposit_totals.sql

-- BEGIN MIGRATION: 20261130_atomic_simulation_ticket_settlement.sql
begin;

create or replace function public.settle_simulation_ticket(
  p_bet_id uuid, p_event_id text, p_final_score text, p_outcomes jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ticket public.bets%rowtype;
  wallet public.wallets%rowtype;
  final_status public.bets.status%type;
  leg_won public.bet_selections.status%type := 'won';
  leg_lost public.bet_selections.status%type := 'lost';
  payment numeric := 0;
  scores jsonb;
begin
  select * into ticket from public.bets where id = p_bet_id for update;
  if not found or ticket.status <> 'pending' then return null; end if;

  update public.bet_selections as leg
  set status = case when outcome.won then leg_won else leg_lost end
  from jsonb_to_recordset(p_outcomes) as outcome(id uuid, won boolean)
  where leg.id = outcome.id and leg.bet_id = p_bet_id
    and leg.event_id = p_event_id and leg.status = 'pending';

  scores := coalesce(ticket.metadata->'finalScores', '{}'::jsonb) ||
    jsonb_build_object(p_event_id, p_final_score);
  ticket.metadata := coalesce(ticket.metadata, '{}'::jsonb) || jsonb_build_object('finalScores', scores);

  if exists (select 1 from public.bet_selections where bet_id = p_bet_id and status = 'pending') then
    update public.bets set metadata = ticket.metadata where id = p_bet_id;
    return null;
  end if;

  if exists (select 1 from public.bet_selections where bet_id = p_bet_id and status <> 'won') then
    final_status := 'lost';
  else
    final_status := 'won';
    payment := ticket.potential_payout;

    update public.wallets
    set balance = balance + payment, updated_at = now()
    where user_id = ticket.user_id
    returning * into strict wallet;

    insert into public.transactions (user_id, wallet_id, type, amount, currency, status, description)
    values (ticket.user_id, wallet.id, 'bet_win', payment, wallet.currency, 'completed', 'Bet won - ' || ticket.id);
  end if;

  update public.bets
  set status = final_status, settled_at = now(), payout = payment, metadata = ticket.metadata
  where id = p_bet_id;

  if final_status = 'won' then
    return jsonb_build_object('userId', ticket.user_id, 'payout', payment,
      'balance', wallet.balance, 'currency', wallet.currency);
  end if;
  return null;
end;
$$;

revoke all on function public.settle_simulation_ticket(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.settle_simulation_ticket(uuid, text, text, jsonb) to service_role;

commit;
-- END MIGRATION: 20261130_atomic_simulation_ticket_settlement.sql

-- BEGIN MIGRATION: 20261130_lower_ghana_deposit_minimum.sql
begin;

-- Lower the minimum for new Ghana deposits to GHS 50.
create or replace function public.prepare_ghana_deposit(
  p_user_id uuid, p_provider text, p_key uuid, p_reference text, p_amount numeric,
  p_account_number text, p_metadata jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  active text;
begin
  if p_provider is null or p_provider not in ('moolre', 'paystack') or p_key is null
      or p_amount is null or p_amount < 50 or p_amount > 100000 or p_amount <> round(p_amount, 2) then
    raise exception 'Invalid Ghana deposit request';
  end if;
  select active_provider into strict active from public.ghana_deposit_settings where singleton for share;
  select * into wallet from public.wallets where user_id = p_user_id for update;
  if not found or wallet.frozen or not exists (
    select 1 from public.users where id = p_user_id and country = 'GH' and account_status = 'active'
  ) then
    raise exception 'Wallet is unavailable for this deposit';
  end if;
  if wallet.currency is distinct from 'GHS' and (
    coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
    or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
  ) then
    raise exception 'A GHS wallet is required for this deposit';
  end if;

  select * into payment from public.deposit_requests where user_id = p_user_id and ghana_idempotency_key = p_key;
  if found then
    if payment.payment_provider::text is distinct from p_provider or payment.amount is distinct from p_amount
      or payment.account_number is distinct from p_account_number
      or not (coalesce(payment.metadata, '{}'::jsonb) @> p_metadata) then
      raise exception 'Deposit retry details do not match the original request';
    end if;
    return jsonb_build_object('created', false, 'deposit', to_jsonb(payment));
  end if;
  if active is distinct from p_provider then raise exception 'This deposit provider is currently unavailable'; end if;

  insert into public.deposit_requests
    (user_id, payment_provider, ghana_idempotency_key, reference, amount, currency, status, account_number, metadata)
  values (p_user_id, p_provider::public.payment_provider, p_key, p_reference, p_amount, 'GHS', 'pending', p_account_number, p_metadata)
  returning * into payment;
  return jsonb_build_object('created', true, 'deposit', to_jsonb(payment));
end;
$$;

commit;
-- END MIGRATION: 20261130_lower_ghana_deposit_minimum.sql

-- BEGIN MIGRATION: 20261130_restore_moolre_settlement_rpc.sql
begin;

-- Restore the RPC used by customer, webhook, worker and admin verification.

create table if not exists public.ghana_deposit_settlements (
  deposit_id uuid primary key references public.deposit_requests(id),
  provider text not null check (provider in ('moolre', 'paystack')),
  transaction_id text not null,
  amount numeric not null,
  settled_at timestamptz not null default now(),
  unique (provider, transaction_id)
);

alter table public.ghana_deposit_settlements enable row level security;
revoke all on public.ghana_deposit_settlements from public, anon, authenticated;

create or replace function public.finalize_verified_moolre_ghana_deposit(
  p_deposit_id uuid, p_transaction_id text, p_provider_payload jsonb
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  payment public.deposit_requests%rowtype;
  wallet public.wallets%rowtype;
  result jsonb;
begin
  select * into payment from public.deposit_requests where id = p_deposit_id and payment_provider = 'moolre' for update;
  if not found then raise exception 'Moolre deposit not found'; end if;
  if payment.ghana_idempotency_key is not null and payment.status = 'pending' then
    select * into wallet from public.wallets where user_id = payment.user_id for update;
    if not found or wallet.frozen or payment.currency is distinct from 'GHS' or not exists (
      select 1 from public.users where id = payment.user_id and country = 'GH' and account_status = 'active'
    ) then raise exception 'Wallet is unavailable for this deposit'; end if;
    if wallet.currency is distinct from 'GHS' and (
      coalesce(wallet.currency_locked, false) or coalesce(wallet.balance, 0) <> 0
      or coalesce(wallet.bonus_balance, 0) <> 0 or coalesce(wallet.cashback_balance, 0) <> 0
    ) then raise exception 'A GHS wallet is required for this deposit'; end if;
  end if;

  select to_jsonb(public.finalize_moolre_deposit(p_deposit_id, p_transaction_id, p_provider_payload)) into result;
  if payment.ghana_idempotency_key is not null and payment.status = 'pending'
    and exists (select 1 from public.deposit_requests where id = payment.id and status = 'completed') then
    update public.wallets set currency = 'GHS', currency_locked = true, updated_at = now() where id = wallet.id;
    insert into public.ghana_deposit_settlements (deposit_id, provider, transaction_id, amount)
      values (payment.id, 'moolre', p_transaction_id, payment.amount);
  end if;
  return result;
end;
$$;

revoke all on function public.finalize_verified_moolre_ghana_deposit(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.finalize_verified_moolre_ghana_deposit(uuid, text, jsonb) to service_role;

notify pgrst, 'reload schema';

commit;
-- END MIGRATION: 20261130_restore_moolre_settlement_rpc.sql

-- BEGIN MIGRATION: 20261201_affiliate_commission_notifications.sql
begin;

create or replace function public.notify_affiliate_commission_earned()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient uuid;
  event_label text;
begin
  if new.commission_amount is null or new.commission_amount <= 0 then
    return new;
  end if;

  select affiliate.user_id into recipient
  from public.affiliates as affiliate
  where affiliate.id = new.affiliate_id;

  if recipient is null then
    return new;
  end if;

  event_label := case new.event_type::text
    when 'deposit_cpa' then 'first-deposit CPA commission'
    when 'deposit_hybrid' then 'hybrid deposit commission'
    when 'deposit_rev_share' then 'deposit commission'
    when 'bet_rev_share' then 'bet revenue share'
    else 'affiliate commission'
  end;

  insert into public.notifications (user_id, type, title, message, data)
  values (
    recipient,
    'system',
    'Affiliate commission earned',
    'You earned USD ' || pg_catalog.to_char(new.commission_amount, 'FM999999999999990.00') ||
      ' in ' || event_label || '.',
    pg_catalog.jsonb_build_object(
      'commission_event_id', new.id,
      'event_type', new.event_type,
      'amount', new.commission_amount,
      'currency', 'USD'
    )
  );

  return new;
end;
$$;

revoke all on function public.notify_affiliate_commission_earned() from public, anon, authenticated;

drop trigger if exists notify_affiliate_commission_earned on public.affiliate_commission_logs;
create trigger notify_affiliate_commission_earned
after insert on public.affiliate_commission_logs
for each row execute function public.notify_affiliate_commission_earned();

commit;
-- END MIGRATION: 20261201_affiliate_commission_notifications.sql

-- BEGIN MIGRATION: 20261201_private_receipt_bucket.sql
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('screenshots', 'screenshots', false, 3145728, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;
-- END MIGRATION: 20261201_private_receipt_bucket.sql

-- BEGIN MIGRATION: 20261202_affiliate_demo_bets.sql
begin;

alter table public.bets add column if not exists is_demo boolean not null default false;

create table if not exists public.affiliate_demo_wallets (
  user_id uuid primary key references public.users(id),
  balance numeric(18, 2) not null default 50000 check (balance >= 0)
);

alter table public.affiliate_demo_wallets enable row level security;
revoke all on public.affiliate_demo_wallets from public, anon, authenticated;
grant select on public.affiliate_demo_wallets to service_role;

create or replace function public.place_affiliate_demo_bet(
  p_user_id uuid, p_stake numeric, p_bet_type text, p_share_code text, p_selections jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ticket public.bets%rowtype;
  ticket_type public.bets.bet_type%type := p_bet_type;
  remaining numeric;
  total_odds numeric := 1;
  priced_leg record;
begin
  if not exists (select 1 from public.affiliates where user_id = p_user_id) then
    raise exception 'AFFILIATE_REQUIRED';
  end if;
  if p_stake is null or p_stake < 200 or p_stake > 100000 or p_stake <> round(p_stake, 2)
    or p_share_code is null or p_share_code !~ '^[A-Z2-9]{8}$'
    or p_selections is null or jsonb_typeof(p_selections) <> 'array'
    or jsonb_array_length(p_selections) not between 1 and 20 then
    raise exception 'INVALID_DEMO_BET';
  end if;

  for priced_leg in select * from jsonb_to_recordset(p_selections) as selection(
    event_id text, event_name text, market_type text, selection text, odds numeric
  ) loop
    if priced_leg.odds is null or priced_leg.odds not between 1.01 and 1000 then
      raise exception 'INVALID_DEMO_BET';
    end if;
    total_odds := total_odds * priced_leg.odds;
  end loop;

  insert into public.affiliate_demo_wallets (user_id) values (p_user_id)
  on conflict (user_id) do nothing;
  update public.affiliate_demo_wallets set balance = balance - p_stake
  where user_id = p_user_id and balance >= p_stake returning balance into remaining;
  if not found then raise exception 'INSUFFICIENT_DEMO_BALANCE'; end if;

  insert into public.bets (user_id, event_id, odds, stake, potential_payout, payout, status, bet_type, use_bonus, share_code, is_demo)
  values (p_user_id, case when jsonb_array_length(p_selections) = 1 then p_selections->0->>'event_id' end,
    total_odds, p_stake, round(p_stake * total_odds, 2), 0, 'pending', ticket_type, false, p_share_code, true)
  returning * into ticket;

  insert into public.bet_selections (bet_id, event_id, event_name, market_type, selection, odds)
  select ticket.id, leg.event_id, leg.event_name, leg.market_type, leg.selection, leg.odds
  from jsonb_populate_recordset(null::public.bet_selections, p_selections) as leg;

  insert into public.odds_snapshots (bet_id, event_id, market_type, selection, odds_value, source, captured_at)
  select ticket.id, snapshot.event_id, snapshot.market_type, snapshot.selection, snapshot.odds_value, 'internal', now()
  from jsonb_array_elements(p_selections) as selections(leg)
  cross join lateral jsonb_populate_record(null::public.odds_snapshots, leg || jsonb_build_object('odds_value', leg->'odds')) as snapshot;

  return jsonb_build_object('bet_id', ticket.id, 'share_code', ticket.share_code,
    'stake', ticket.stake, 'odds', ticket.odds, 'potential_payout', ticket.potential_payout,
    'status', ticket.status, 'is_demo', true, 'demo_balance', remaining);
end;
$$;

revoke all on function public.place_affiliate_demo_bet(uuid, numeric, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.place_affiliate_demo_bet(uuid, numeric, text, text, jsonb) to service_role;

create or replace function public.settle_affiliate_demo_balance()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  credit numeric;
begin
  if new.is_demo is distinct from old.is_demo then
    raise exception 'Bet funding type cannot be changed';
  end if;
  if not new.is_demo or new.status = old.status then return new; end if;
  if old.status <> 'pending' then raise exception 'Demo bet is already settled'; end if;

  if new.status = 'won' then
    credit := new.potential_payout;
  elsif new.status = 'void' then
    credit := new.stake;
  else
    return new;
  end if;

  update public.affiliate_demo_wallets set balance = balance + credit where user_id = new.user_id;
  if not found then raise exception 'Demo wallet missing'; end if;
  return new;
end;
$$;

revoke all on function public.settle_affiliate_demo_balance() from public, anon, authenticated;
drop trigger if exists settle_affiliate_demo_balance on public.bets;
create trigger settle_affiliate_demo_balance before update of status, is_demo on public.bets
for each row execute function public.settle_affiliate_demo_balance();

create or replace function public.settle_simulation_ticket(
  p_bet_id uuid, p_event_id text, p_final_score text, p_outcomes jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ticket public.bets%rowtype;
  wallet public.wallets%rowtype;
  final_status public.bets.status%type;
  leg_won public.bet_selections.status%type := 'won';
  leg_lost public.bet_selections.status%type := 'lost';
  payment numeric := 0;
  scores jsonb;
begin
  select * into ticket from public.bets where id = p_bet_id for update;
  if not found or ticket.status <> 'pending' then return null; end if;

  update public.bet_selections as leg
  set status = case when outcome.won then leg_won else leg_lost end
  from jsonb_to_recordset(p_outcomes) as outcome(id uuid, won boolean)
  where leg.id = outcome.id and leg.bet_id = p_bet_id
    and leg.event_id = p_event_id and leg.status = 'pending';

  scores := coalesce(ticket.metadata->'finalScores', '{}'::jsonb) ||
    jsonb_build_object(p_event_id, p_final_score);
  ticket.metadata := coalesce(ticket.metadata, '{}'::jsonb) || jsonb_build_object('finalScores', scores);

  if exists (select 1 from public.bet_selections where bet_id = p_bet_id and status = 'pending') then
    update public.bets set metadata = ticket.metadata where id = p_bet_id;
    return null;
  end if;

  if exists (select 1 from public.bet_selections where bet_id = p_bet_id and status <> 'won') then
    final_status := 'lost';
  else
    final_status := 'won';
    payment := ticket.potential_payout;

    if not ticket.is_demo then
      update public.wallets
      set balance = balance + payment, updated_at = now()
      where user_id = ticket.user_id
      returning * into strict wallet;

      insert into public.transactions (user_id, wallet_id, type, amount, currency, status, description)
      values (ticket.user_id, wallet.id, 'bet_win', payment, wallet.currency, 'completed', 'Bet won - ' || ticket.id);
    end if;
  end if;

  update public.bets
  set status = final_status, settled_at = now(), payout = payment, metadata = ticket.metadata
  where id = p_bet_id;

  if final_status = 'won' and not ticket.is_demo then
    return jsonb_build_object('userId', ticket.user_id, 'payout', payment,
      'balance', wallet.balance, 'currency', wallet.currency);
  end if;
  return null;
end;
$$;

revoke all on function public.settle_simulation_ticket(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.settle_simulation_ticket(uuid, text, text, jsonb) to service_role;

commit;
-- END MIGRATION: 20261202_affiliate_demo_bets.sql

-- BEGIN MIGRATION: 20261202_require_approved_affiliate_demo_bets.sql
begin;

create or replace function public.place_affiliate_demo_bet(
  p_user_id uuid, p_stake numeric, p_bet_type text, p_share_code text, p_selections jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ticket public.bets%rowtype;
  ticket_type public.bets.bet_type%type := p_bet_type;
  remaining numeric;
  total_odds numeric := 1;
  priced_leg record;
begin
  if not exists (select 1 from public.affiliates where user_id = p_user_id and approval_status = 'approved') then
    raise exception 'AFFILIATE_REQUIRED';
  end if;
  if p_stake is null or p_stake < 200 or p_stake > 100000 or p_stake <> round(p_stake, 2)
    or p_share_code is null or p_share_code !~ '^[A-Z2-9]{8}$'
    or p_selections is null or jsonb_typeof(p_selections) <> 'array'
    or jsonb_array_length(p_selections) not between 1 and 20 then
    raise exception 'INVALID_DEMO_BET';
  end if;

  for priced_leg in select * from jsonb_to_recordset(p_selections) as selection(
    event_id text, event_name text, market_type text, selection text, odds numeric
  ) loop
    if priced_leg.odds is null or priced_leg.odds not between 1.01 and 1000 then
      raise exception 'INVALID_DEMO_BET';
    end if;
    total_odds := total_odds * priced_leg.odds;
  end loop;

  insert into public.affiliate_demo_wallets (user_id) values (p_user_id)
  on conflict (user_id) do nothing;
  update public.affiliate_demo_wallets set balance = balance - p_stake
  where user_id = p_user_id and balance >= p_stake returning balance into remaining;
  if not found then raise exception 'INSUFFICIENT_DEMO_BALANCE'; end if;

  insert into public.bets (user_id, event_id, odds, stake, potential_payout, payout, status, bet_type, use_bonus, share_code, is_demo)
  values (p_user_id, case when jsonb_array_length(p_selections) = 1 then p_selections->0->>'event_id' end,
    total_odds, p_stake, round(p_stake * total_odds, 2), 0, 'pending', ticket_type, false, p_share_code, true)
  returning * into ticket;

  insert into public.bet_selections (bet_id, event_id, event_name, market_type, selection, odds)
  select ticket.id, leg.event_id, leg.event_name, leg.market_type, leg.selection, leg.odds
  from jsonb_populate_recordset(null::public.bet_selections, p_selections) as leg;

  insert into public.odds_snapshots (bet_id, event_id, market_type, selection, odds_value, source, captured_at)
  select ticket.id, snapshot.event_id, snapshot.market_type, snapshot.selection, snapshot.odds_value, 'internal', now()
  from jsonb_array_elements(p_selections) as selections(leg)
  cross join lateral jsonb_populate_record(null::public.odds_snapshots, leg || jsonb_build_object('odds_value', leg->'odds')) as snapshot;

  return jsonb_build_object('bet_id', ticket.id, 'share_code', ticket.share_code,
    'stake', ticket.stake, 'odds', ticket.odds, 'potential_payout', ticket.potential_payout,
    'status', ticket.status, 'is_demo', true, 'demo_balance', remaining);
end;
$$;

revoke all on function public.place_affiliate_demo_bet(uuid, numeric, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.place_affiliate_demo_bet(uuid, numeric, text, text, jsonb) to service_role;

commit;
-- END MIGRATION: 20261202_require_approved_affiliate_demo_bets.sql
