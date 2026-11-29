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
