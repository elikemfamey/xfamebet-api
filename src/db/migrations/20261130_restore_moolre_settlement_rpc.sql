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
