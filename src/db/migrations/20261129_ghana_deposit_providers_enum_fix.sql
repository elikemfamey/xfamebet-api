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
