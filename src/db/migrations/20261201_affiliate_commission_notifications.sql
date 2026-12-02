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
