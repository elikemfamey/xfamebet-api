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
