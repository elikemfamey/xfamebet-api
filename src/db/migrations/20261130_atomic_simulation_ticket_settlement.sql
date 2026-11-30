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
