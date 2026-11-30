import cron from 'node-cron';
import { supabase } from '../config/supabase';
import { redis } from '../config/redis';
import { fetchAndCacheLiveScores as fetchFromApiFootball, getCachedLiveScores } from '../services/liveScoreService';
import { ingestApiFootballLiveOdds } from '../services/apiFootballLiveOddsService';
import { SimulationEngine } from '../services/simulationEngine';
import { ScriptedMatchEngine } from '../services/scriptedMatchEngine';
import { refreshPopularMatches } from '../services/popularMatchService';
import { logger } from '../utils/logger';
import { MoolreService } from '../services/moolreService';
import { paystackConfig, verifyAndSettlePaystack } from '../services/paystackDepositService';
import { NotificationService } from '../services/notificationService';
import { ingestUpcomingFootballOdds, expireStaleUpcomingFootballOdds } from '../services/upcomingFootballOddsService';
import { settlePendingBets } from '../services/betSettlementService';
import { ingestUpcomingBasketballOdds } from '../services/oddsIngestionService';

async function fetchLiveScores(): Promise<void> {
  try {
    await fetchFromApiFootball();
    await redis.set('live_scores:provider_health', JSON.stringify({ activeSource: 'api_football', lastSuccessAt: new Date().toISOString(), lastFailureAt: null }));
  } catch (apiErr: any) {
    logger.error('[LiveScores] API-Football failed; retaining only fresh cached scores', { message: apiErr.message });
    await redis.set('live_scores:provider_health', JSON.stringify({ activeSource: 'api_football_unavailable', lastSuccessAt: null, lastFailureAt: new Date().toISOString(), lastFailure: apiErr.message }));
  }
}

async function fetchLiveOdds(): Promise<void> {
  const scores = await getCachedLiveScores();
  await ingestApiFootballLiveOdds(scores);
}

export function startWorkers() {
  let reconcilingGhanaDeposits = false;
  cron.schedule('*/15 * * * *', async () => {
    if (reconcilingGhanaDeposits) return;
    reconcilingGhanaDeposits = true;
    try {
      for (const provider of ['moolre', 'paystack'] as const) {
        if (provider === 'moolre' ? !MoolreService.isConfigured() : !paystackConfig()) continue;
        const query = supabase.from('deposit_requests').select('id, reference, amount, status, user_id, metadata')
          .eq('payment_provider', provider).eq('status', 'pending')
          .lt('created_at', new Date(Date.now() - 60_000).toISOString())
          .order('ghana_checked_at', { nullsFirst: true }).order('created_at').limit(30);
        const { data: pending, error } = await (provider === 'paystack' ? query.not('ghana_idempotency_key', 'is', null) : query);
        if (error) {
          logger.warn('Could not list pending Ghana deposits', {
            provider, databaseCode: error.code, databaseMessage: error.message,
          });
          continue;
        }
        for (const deposit of pending ?? []) {
          const { error: checkedError } = await supabase.from('deposit_requests')
            .update({ ghana_checked_at: new Date().toISOString() }).eq('id', deposit.id).eq('status', 'pending');
          if (checkedError) {
            logger.warn('Could not record Ghana deposit reconciliation check', {
              provider, depositId: deposit.id, databaseCode: checkedError.code,
            });
          }
          try {
            if (provider === 'paystack') await verifyAndSettlePaystack(deposit);
            else {
              const result = await MoolreService.verifyAndCredit(deposit);
              if (result?.user_id && !result.already_completed) {
                await NotificationService.send(result.user_id, 'deposit_approved', 'Deposit Approved',
                  `Your Moolre deposit of GHS ${result.amount} has been credited.`);
              }
            }
          } catch { logger.warn('Ghana deposit reconciliation failed', { provider, depositId: deposit.id }); }
        }
      }
    } catch { logger.error('Ghana deposit reconciliation worker failed'); }
    finally { reconcilingGhanaDeposits = false; }
  });
  // Refresh popular matches every day at midnight
  cron.schedule('0 0 * * *', async () => {
    try {
      await refreshPopularMatches();
    } catch (err) {
      logger.error('Popular matches refresh error', { err });
    }
  });

  // Reset responsible gambling daily counters at midnight
  cron.schedule('0 0 * * *', async () => {
    try {
      await supabase.from('responsible_gambling_limits')
        .update({ current_amount: 0, period_reset_at: new Date().toISOString() })
        .eq('period', 'daily');
      logger.info('Daily RG limits reset');
    } catch (err) {
      logger.error('RG limits reset error', { err });
    }
  });

  // Reset weekly limits on Monday midnight
  cron.schedule('0 0 * * 1', async () => {
    try {
      await supabase.from('responsible_gambling_limits')
        .update({ current_amount: 0, period_reset_at: new Date().toISOString() })
        .eq('period', 'weekly');
      logger.info('Weekly RG limits reset');
    } catch (err) {
      logger.error('Weekly RG reset error', { err });
    }
  });

  // Reset monthly limits on 1st of month
  cron.schedule('0 0 1 * *', async () => {
    try {
      await supabase.from('responsible_gambling_limits')
        .update({ current_amount: 0, period_reset_at: new Date().toISOString() })
        .eq('period', 'monthly');
      logger.info('Monthly RG limits reset');
    } catch (err) {
      logger.error('Monthly RG reset error', { err });
    }
  });

  // Expire promo codes every hour
  cron.schedule('0 * * * *', async () => {
    try {
      await supabase.from('promo_codes')
        .update({ status: 'expired' })
        .eq('status', 'active')
        .lt('expires_at', new Date().toISOString());
    } catch (err) {
      logger.error('Promo code expiry error', { err });
    }
  });

  // Expire bonus grants
  cron.schedule('0 * * * *', async () => {
    try {
      await supabase.from('user_bonus_grants')
        .update({ status: 'expired' })
        .eq('status', 'active')
        .lt('expires_at', new Date().toISOString());
    } catch (err) {
      logger.error('Bonus grant expiry error', { err });
    }
  });

  // Claim due matches every 35 seconds. The status predicate makes this safe across workers.
  setInterval(async () => {
    try {
      const cutoff = new Date().toISOString();
      const { data: due } = await supabase
        .from('simulated_matches')
        .select('id, is_scripted, sport')
        .eq('status', 'scheduled')
        .lte('scheduled_at', cutoff);

      for (const match of due ?? []) {
        const { data: claimed } = await supabase.from('simulated_matches')
          .update({ status: 'live', started_at: new Date().toISOString(), paused_at: null })
          .eq('id', match.id).eq('status', 'scheduled').lte('scheduled_at', cutoff).select('id').single();
        if (!claimed) continue;
        const isScripted = (match as any).is_scripted;
        if (isScripted) {
          if (!ScriptedMatchEngine.isActive(match.id)) {
            await ScriptedMatchEngine.startMatch(match.id);
            logger.info(`Auto-started scripted match ${match.id}`);
          }
        } else {
          if (!SimulationEngine.isActive(match.id)) {
            await SimulationEngine.startMatch(match.id);
            logger.info(`Auto-started simulation match ${match.id}`);
          }
        }
      }
    } catch (err) {
      logger.error('Match auto-start error', { err });
    }
  }, 35_000);

  // Sportsbook/live data ingestion. Simulations are started only through admin routes.

  // API-Football is the global authority for real-football upcoming fixtures and odds.
  cron.schedule('0 */5 * * *', () => {
    ingestUpcomingFootballOdds().catch(err => logger.error('Upcoming football odds worker error', { err }));
  });
  // NBA, EuroLeague and WNBA headline odds, bounded for a small provider plan.
  cron.schedule('15 */6 * * *', () => {
    ingestUpcomingBasketballOdds().catch(err => logger.error('Upcoming basketball odds worker error', { err }));
  });
  // A five-hour refresh must not leave old prices bettable for the remaining gap.
  cron.schedule('0 * * * *', () => {
    expireStaleUpcomingFootballOdds().catch(err => logger.error('Upcoming football odds expiry error', { err }));
  });
  cron.schedule('*/5 * * * *', () => {
    settlePendingBets().catch(err => logger.error('Football settlement worker error', { err }));
  });

  // Fetch API-Football live scores every 60 seconds.
  setInterval(async () => {
    try {
      await fetchLiveScores();
    } catch (err) {
      logger.error('Live scores worker error', { err });
    }
  }, 60_000);

  // Poll API-Football in-play odds every 60 seconds.
  setInterval(() => {
    fetchLiveOdds().catch((err: unknown) => logger.warn('Live odds worker error', {
      message: err instanceof Error ? err.message : String(err),
    }));
  }, 60_000);

  // Run one immediate ingestion pass on startup (non-blocking)
  setImmediate(async () => {
    // Start the small, customer-facing upcoming pipeline first. The older
    // live-score refresh may take longer and must not delay it.
    ingestUpcomingFootballOdds().catch(err => logger.error('Initial upcoming football ingestion error', { err }));
    ingestUpcomingBasketballOdds().catch(err => logger.error('Initial upcoming basketball ingestion error', { err }));
    try {
      await fetchLiveScores();
      await fetchLiveOdds();
      await settlePendingBets();
      await refreshPopularMatches();
    } catch (err) {
      logger.error('Initial ingestion error', { err });
    }
  });

  // Recover simulations that were live when the server last crashed/restarted.
  // resumeMatch calculates the correct minute from started_at, so the timer
  // picks up at the actual elapsed time rather than the last saved DB tick.
  setImmediate(async () => {
    try {
      const { data: liveMatches } = await supabase
        .from('simulated_matches')
        .select('id, is_scripted')
        .eq('status', 'live');
      for (const match of liveMatches ?? []) {
        if ((match as any).is_scripted) {
          await ScriptedMatchEngine.resumeMatch(match.id);
        } else {
          await SimulationEngine.resumeMatch(match.id);
        }
        logger.info(`Recovered live simulation ${match.id} after restart`);
      }
    } catch (err) {
      logger.error('Simulation recovery error', { err });
    }
  });

  logger.info('Background workers started');
}
