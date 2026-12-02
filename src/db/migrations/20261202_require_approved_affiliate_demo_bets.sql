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
