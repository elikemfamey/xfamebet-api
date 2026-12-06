import { setTimeout as delay } from 'node:timers/promises';
import { supabase } from '../config/supabase';
import { broadcastBetWon, broadcastWalletUpdate } from '../socket';
import { logger } from '../utils/logger';
import { withGhanaWalletLock as withWalletLock } from './ghanaDepositService';

export async function settleSimulationTicket(
  betId: string,
  userId: string,
  eventId: string,
  finalScore: string,
  outcomes: { id: string; won: boolean }[],
  isDemo = false,
) {
  try {
    // Coordinate with the existing balance writers that share the wallet lock.
    const deadline = Date.now() + 31_000;
    do {
      const result = await withWalletLock(userId, async () => supabase.rpc('settle_simulation_ticket', {
        p_bet_id: betId,
        p_event_id: eventId,
        p_final_score: finalScore,
        p_outcomes: outcomes,
      }));
      if (result) {
        if (result.error) throw result.error;
        if (result.data) {
          const { payout, balance, currency } = result.data;
          broadcastWalletUpdate(userId, balance);
          broadcastBetWon(userId, { betId, amount: payout, currency });
        } else if (isDemo) {
          const { data: winner, error } = await supabase.from('bets').select('share_code,payout')
            .eq('id', betId).eq('user_id', userId).eq('status', 'won').eq('is_demo', true).maybeSingle();
          if (error) throw error;
          if (winner) broadcastBetWon(userId, {
            betId, isDemo: true, amount: Number(winner.payout), currency: 'GHS', shareCode: winner.share_code ?? undefined,
          });
        }
        return;
      }
      await delay(250);
    } while (Date.now() < deadline);
    throw new Error('Wallet is busy');
  } catch (error) {
    logger.error('Failed to settle simulation ticket', { betId, eventId, error });
  }
}
