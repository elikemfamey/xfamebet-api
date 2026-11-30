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
