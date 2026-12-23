import { Router } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { supabase } from '../../config/supabase';
import { WalletService } from '../../services/walletService';
import { FraudService } from '../../services/fraudService';
import { NotificationService } from '../../services/notificationService';
import { AffiliateService } from '../../services/affiliateService';
import { authenticate, requireAdmin } from '../../middleware/auth';
import { validateBody } from '../../middleware/validate';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response';
import { betLimiter } from '../../middleware/rateLimiter';
import { broadcastBetWon } from '../../socket';
import { estimateFootballMarkets } from '../../services/liveOddsRegulator';
import { getCachedLiveScores } from '../../services/liveScoreService';
import { resolveCanonicalEventId } from '../../services/liveFixtureIdentityService';

const router = Router();
const MINIMUM_STAKE_GHS = 200;
const MAXIMUM_STAKE = 100000;

// Generates an 8-char booking code avoiding visually ambiguous chars
function generateShareCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

// ── PUBLIC: look up bet by share code (no auth required) ──────────────────────
router.get('/share/:code', async (req, res) => {
  const code = req.params.code.toUpperCase();
  const { data } = await supabase
    .from('bets')
    .select('id, share_code, odds, stake, potential_payout, bet_type, placed_at, is_demo, bet_selections(event_id, event_name, market_type, selection, odds)')
    .eq('share_code', code)
    .single();

  if (!data) return sendError(res, 'Bet code not found', 404);
  const { is_demo, stake, potential_payout, ...booking } = data;
  return sendSuccess(res, is_demo ? booking : { ...booking, stake, potential_payout });
});

router.use(authenticate);

async function getStakeLimits(userId: string) {
  const { data: affiliate, error: affiliateError } = await supabase.from('affiliates').select('id')
    .eq('user_id', userId).eq('approval_status', 'approved').limit(1).maybeSingle();
  if (affiliateError) throw affiliateError;
  if (affiliate) {
    const { data: demoWallet, error: demoError } = await supabase.from('affiliate_demo_wallets')
      .select('balance').eq('user_id', userId).maybeSingle();
    if (demoError) throw demoError;
    return { currency: 'GHS', minimum: MINIMUM_STAKE_GHS, maximum: MAXIMUM_STAKE, demo_balance: Number(demoWallet?.balance ?? 50000) };
  }
  const wallet = await WalletService.getBalance(userId);
  const currency = wallet.currency;
  if (currency === 'GHS') return { currency, minimum: MINIMUM_STAKE_GHS, maximum: MAXIMUM_STAKE };

  const { data, error } = await supabase.from('currency_exchange_rates')
    .select('currency, usd_rate').in('currency', ['GHS', currency]);
  if (error) throw error;
  const ghsRate = Number(data?.find(rate => rate.currency === 'GHS')?.usd_rate);
  const walletRate = currency === 'USD' ? 1 : Number(data?.find(rate => rate.currency === currency)?.usd_rate);
  const converted = MINIMUM_STAKE_GHS * ghsRate / walletRate;
  if (!Number.isFinite(converted) || converted <= 0) throw new Error('Stake exchange rate is unavailable');

  // Drop floating-point noise so exact cent amounts round up only when needed.
  const minorUnits = Number((converted * 100).toPrecision(15));
  return { currency, minimum: Math.ceil(minorUnits) / 100, maximum: MAXIMUM_STAKE };
}

router.get('/stake-limits', async (req, res) => {
  try {
    const limits = await getStakeLimits(req.user!.id);
    res.set('Cache-Control', 'no-store');
    return sendSuccess(res, limits);
  } catch {
    return sendError(res, 'Stake limits are temporarily unavailable', 503);
  }
});

const selectionSchema = z.object({
  event_id: z.string(),
  event_name: z.string(),
  market_type: z.string(),
  selection: z.string(),
  odds: z.number().min(1.01).max(1000),
});

const placeBetSchema = z.object({
  stake: z.number().positive().max(MAXIMUM_STAKE),
  bet_type: z.enum(['single', 'multi', 'accumulator', 'system', 'bet_builder']),
  use_bonus: z.boolean().default(false),
  selections: z.array(selectionSchema).min(1).max(20),
});

type PlaceBetBody = z.infer<typeof placeBetSchema>;

type Selection = z.infer<typeof selectionSchema>;
type CurrentOdds = { odds_value: number; status: string; is_live: boolean; provider_updated_at?: string | null; updated_at?: string | null; source: string };

/**
 * Estimates are intentionally computed rather than written to odds_feed. On
 * placement, recreate the current estimate from the authoritative fixture
 * metadata so a client cannot invent a selection or price.
 */
async function currentEstimatedOdds(selection: Selection): Promise<CurrentOdds | null> {
  const scores = await getCachedLiveScores();
  for (const score of scores) {
    if (await resolveCanonicalEventId(score) !== selection.event_id) continue;
    const rows = estimateFootballMarkets({ eventId: selection.event_id, home: score.home_team, away: score.away_team, league: score.league, startsAt: score.starts_at ?? new Date().toISOString(), isLive: true, homeScore: score.home_score, awayScore: score.away_score, minute: score.minute });
    const row = rows.find(item => item.market_type === selection.market_type && item.selection === selection.selection);
    return row ? { odds_value: Number(row.odds_value), status: 'active', is_live: true, source: 'estimate' } : null;
  }

  const { data: fixture } = await supabase.from('upcoming_football_fixture_mappings')
    .select('home_team,away_team,competition_name,starts_at').eq('canonical_event_id', selection.event_id).maybeSingle();
  if (!fixture) return null;
  const rows = estimateFootballMarkets({ eventId: selection.event_id, home: fixture.home_team, away: fixture.away_team, league: fixture.competition_name, startsAt: fixture.starts_at, isLive: false });
  const row = rows.find(item => item.market_type === selection.market_type && item.selection === selection.selection);
  return row ? { odds_value: Number(row.odds_value), status: 'active', is_live: false, source: 'estimate' } : null;
}

// POST /bets/place
router.post('/place', betLimiter, validateBody(placeBetSchema), async (req, res) => {
  const { stake, bet_type, use_bonus, selections } = req.body as PlaceBetBody;
  const userId = req.user!.id;

  let funding: Awaited<ReturnType<typeof getStakeLimits>>;
  try {
    funding = await getStakeLimits(userId);
    const { currency, minimum } = funding;
    if (stake < minimum) return sendError(res, `Minimum stake is ${currency} ${minimum.toFixed(2)}`, 400);
  } catch {
    return sendError(res, 'Stake limits are temporarily unavailable', 503);
  }

  // Check responsible gambling
  const { data: rgLimit } = await supabase.from('responsible_gambling_limits')
    .select('*').eq('user_id', userId).eq('limit_type', 'bet').single();

  if (rgLimit?.self_excluded) return sendError(res, 'Self-exclusion is active', 403);

  if (funding.demo_balance === undefined && rgLimit?.amount_limit && rgLimit.current_amount + stake > rgLimit.amount_limit) {
    return sendError(res, 'Bet limit reached for this period', 400);
  }

  // Validate odds still active
  for (const sel of selections) {
    const rejectPrice = (error: string, odds?: number) => res.status(400).json({
      success: false, error, code: odds === undefined ? 'MARKET_UNAVAILABLE' : 'ODDS_CHANGED',
      data: { event_id: sel.event_id, market_type: sel.market_type, selection: sel.selection, odds },
    });
    const { data: storedOdds } = await supabase
      .from('odds_feed').select('odds_value, status, is_live, provider_updated_at, updated_at, source')
      .eq('event_id', sel.event_id).eq('market_type', sel.market_type)
      .eq('selection', sel.selection).single();

    const estimatedOdds = (!storedOdds || storedOdds.status !== 'active') ? await currentEstimatedOdds(sel) : null;
    const oddsData = (storedOdds?.status === 'active' ? storedOdds : estimatedOdds) as CurrentOdds | null;

    if (!oddsData || oddsData.status !== 'active') {
      return rejectPrice(`Odds for ${sel.event_name} - ${sel.selection} are no longer available`);
    }

    // A canonical live event may only be accepted from a fresh verified in-play snapshot.
    if (sel.event_id.startsWith('live:football:') && oddsData.source !== 'estimate') {
      const updatedAt = oddsData.provider_updated_at ?? oddsData.updated_at;
      const freshness = oddsData.source === 'odds_api_io_live' ? 4 * 60_000 : 75_000;
      const verifiedSource = oddsData.source === 'api_football_live' || oddsData.source === 'odds_api_io_live';
      const stale = !updatedAt || Date.now() - new Date(updatedAt).getTime() > freshness;
      if (!oddsData.is_live || stale || !verifiedSource) {
        return rejectPrice(`Live odds for ${sel.event_name} are temporarily suspended. Please try again.`);
      }
    }

    // Upcoming canonical football prices are valid for one hour only. This is
    // intentionally separate from live freshness and excludes legacy events.
    if (sel.event_id.startsWith('upcoming:football:') && oddsData.source !== 'estimate') {
      const updatedAt = oddsData.provider_updated_at ?? oddsData.updated_at;
      const freshness = oddsData.source === 'odds_api_io_upcoming' ? 24 * 60 * 60_000 : 60 * 60_000;
      const stale = !updatedAt || Date.now() - new Date(updatedAt).getTime() > freshness;
      const verifiedSource = oddsData.source === 'api_football_upcoming' || oddsData.source === 'odds_api_io_upcoming';
      if (oddsData.is_live || stale || !verifiedSource) {
        return rejectPrice(`Upcoming odds for ${sel.event_name} are temporarily suspended. Please refresh.`);
      }
    }

    // Validate odds haven't moved significantly (anti-latency betting)
    const oddsMovement = Math.abs(oddsData.odds_value - sel.odds) / sel.odds;
    if (oddsMovement > 0.1) {
      return rejectPrice(`Odds have changed for ${sel.event_name}. Please review the new price.`, Number(oddsData.odds_value));
    }
    if (funding.demo_balance !== undefined) sel.odds = Number(oddsData.odds_value);
  }

  if (funding.demo_balance !== undefined) {
    const { data, error } = await supabase.rpc('place_affiliate_demo_bet', {
      p_user_id: userId, p_stake: stake, p_bet_type: bet_type,
      p_share_code: generateShareCode(), p_selections: selections,
    });
    if (error?.message === 'INSUFFICIENT_DEMO_BALANCE') return sendError(res, 'Insufficient demo balance', 400);
    if (error?.message === 'INVALID_DEMO_BET') return sendError(res, 'Invalid demo stake or selections', 400);
    if (error || !data) return sendError(res, 'Could not place demo bet', 503);
    return sendSuccess(res, data, 201);
  }

  // Calculate total odds and payout
  const totalOdds = selections.reduce((acc, s) => acc * s.odds, 1);
  const potentialPayout = parseFloat((stake * totalOdds).toFixed(2));

  // Deduct stake from wallet
  try {
    if (use_bonus) {
      const wallet = await WalletService.getBalance(userId);
      if (wallet.bonus_balance < stake) return sendError(res, 'Insufficient bonus balance', 400);
      await supabase.from('wallets').update({ bonus_balance: wallet.bonus_balance - stake }).eq('user_id', userId);
      await supabase.from('transactions').insert({
        user_id: userId, wallet_id: wallet.id, type: 'bet_stake',
        amount: -stake, currency: wallet.currency, status: 'completed', description: 'Bet stake (bonus)',
      });
    } else {
      await WalletService.debit(userId, stake, 'bet_stake', 'Bet placement');
    }
  } catch (err: unknown) {
    return sendError(res, (err as Error).message, 400);
  }

  // Generate unique share code (retry once on collision)
  let shareCode = generateShareCode();
  const { data: existing } = await supabase.from('bets').select('id').eq('share_code', shareCode).single();
  if (existing) shareCode = generateShareCode();

  // Create bet
  const { data: bet, error: betErr } = await supabase.from('bets').insert({
    user_id: userId,
    event_id: selections.length === 1 ? selections[0].event_id : null,
    odds: totalOdds,
    stake,
    potential_payout: potentialPayout,
    payout: 0,
    status: 'pending',
    bet_type,
    use_bonus,
    share_code: shareCode,
  }).select().single();

  if (betErr || !bet) {
    // Refund on failure
    await WalletService.credit(userId, stake, 'refund', undefined, undefined, 'Bet placement failed - refund');
    return sendError(res, 'Bet placement failed', 500);
  }

  // Store selections and snapshots
  await supabase.from('bet_selections').insert(
    selections.map(s => ({ bet_id: bet.id, ...s }))
  );

  await supabase.from('odds_snapshots').insert(
    selections.map(s => ({
      bet_id: bet.id, event_id: s.event_id, market_type: s.market_type,
      selection: s.selection, odds_value: s.odds, source: 'internal', captured_at: new Date().toISOString(),
    }))
  );

  // Update responsible gambling tracker
  if (rgLimit) {
    await supabase.from('responsible_gambling_limits')
      .update({ current_amount: (rgLimit.current_amount ?? 0) + stake })
      .eq('id', rgLimit.id);
  }

  // Fraud check for large bets
  if (stake > 1000) {
    await FraudService.emitEvent(userId, 'large_bet', { stake, event_id: selections[0]?.event_id });
  } else {
    await FraudService.emitEvent(userId, 'bet_placement', { stake });
  }

  return sendSuccess(res, {
    bet_id: bet.id,
    share_code: shareCode,
    stake,
    odds: totalOdds,
    potential_payout: potentialPayout,
    status: 'pending',
  }, 201);
});

// GET /bets/history
router.get('/history', async (req, res) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = 20;
  const offset = (page - 1) * limit;
  const status = req.query.status as string;

  let query = supabase
    .from('bets')
    .select('*, bet_selections(*)', { count: 'exact' })
    .eq('user_id', req.user!.id)
    .order('placed_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (status) query = query.eq('status', status);

  const { data, count } = await query;
  return sendPaginated(res, data ?? [], count ?? 0, page, limit);
});

// GET /bets/live
router.get('/live', async (req, res) => {
  const { data } = await supabase
    .from('bets')
    .select('*, bet_selections(*)')
    .eq('user_id', req.user!.id)
    .eq('status', 'pending')
    .order('placed_at', { ascending: false });
  return sendSuccess(res, data ?? []);
});

// GET /bets/recent-wins
router.get('/recent-wins', async (req, res) => {
  const userId = req.user!.id;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: wins, error } = await supabase.from('bets')
    .select('id, payout, share_code, is_demo')
    .eq('user_id', userId)
    .eq('status', 'won')
    .gt('payout', 0)
    .gte('settled_at', since)
    .order('settled_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(50);

  if (error) return sendError(res, 'Could not load recent wins', 500);
  if (!wins.length) return sendSuccess(res, []);

  let currency: string | undefined;
  if (wins.some(bet => !bet.is_demo)) {
    const { data: wallet, error: walletError } = await supabase.from('wallets')
      .select('currency').eq('user_id', userId).single();
    if (walletError || !wallet?.currency) return sendError(res, 'Could not load win currency', 500);
    currency = wallet.currency;
  }

  return sendSuccess(res, wins.reverse().map(bet => {
    const booking = { betId: bet.id, shareCode: bet.share_code ?? undefined };
    return { ...booking, amount: Number(bet.payout), currency: bet.is_demo ? 'GHS' : currency, isDemo: Boolean(bet.is_demo) };
  }));
});

// GET /bets/:id
router.get('/:id', async (req, res) => {
  const { data } = await supabase
    .from('bets')
    .select('*, bet_selections(*), odds_snapshots(*)')
    .eq('id', req.params.id)
    .eq('user_id', req.user!.id)
    .single();

  if (!data) return sendError(res, 'Bet not found', 404);
  return sendSuccess(res, data);
});

// GET /bets/admin/all (Admin only)
router.get('/admin/all', requireAdmin, async (req, res) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = 25;
  const offset = (page - 1) * limit;
  const status = req.query.status as string;

  let query = supabase
    .from('bets')
    .select('*, users(username, phone), bet_selections(*)', { count: 'exact' })
    .order('placed_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (status) query = query.eq('status', status);

  const { data, count } = await query;
  return sendPaginated(res, data ?? [], count ?? 0, page, limit);
});

// POST /bets/admin/settle (Admin only)
router.post('/admin/settle/:id', authenticate, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { result } = req.body;

  const { data: bet } = await supabase.from('bets').select('*, bet_selections(*)').eq('id', id).single();
  if (!bet) return sendError(res, 'Bet not found', 404);
  if (bet.status !== 'pending') return sendError(res, 'Bet already settled', 400);

  const newStatus = result === 'won' ? 'won' : result === 'void' ? 'void' : 'lost';
  if (bet.is_demo) {
    const { data: settled, error } = await supabase.from('bets').update({
      status: newStatus, settled_at: new Date().toISOString(),
      payout: newStatus === 'won' ? bet.potential_payout : newStatus === 'void' ? bet.stake : 0,
    }).eq('id', id).eq('status', 'pending').select('id').maybeSingle();
    if (error || !settled) return sendError(res, 'Could not settle demo bet', 409);
    if (newStatus === 'won') {
      broadcastBetWon(bet.user_id, {
        betId: id, isDemo: true, amount: Number(bet.potential_payout), currency: 'GHS', shareCode: bet.share_code ?? undefined,
      });
    }
    return sendSuccess(res, { message: 'Demo bet settled' });
  }
  await supabase.from('bets').update({ status: newStatus, settled_at: new Date().toISOString() }).eq('id', id);

  if (newStatus === 'won') {
    await WalletService.credit(bet.user_id, bet.potential_payout, 'bet_win', undefined, undefined, `Bet won - ${id}`);
    await supabase.from('bets').update({ payout: bet.potential_payout }).eq('id', id);

    // Fetch wallet currency and share code for the win celebration push
    const { data: wallet } = await supabase.from('wallets').select('currency').eq('user_id', bet.user_id).single();
    const currency = wallet?.currency ?? 'USD';
    await NotificationService.send(bet.user_id, 'bet_won', 'Bet Won!', `Congratulations! You won ${currency} ${bet.potential_payout}`);
    broadcastBetWon(bet.user_id, {
      betId: id,
      amount: bet.potential_payout,
      currency,
      shareCode: bet.share_code ?? undefined,
    });
  } else if (newStatus === 'void') {
    await WalletService.credit(bet.user_id, bet.stake, 'refund', undefined, undefined, `Bet voided - stake refunded`);
  } else {
    await NotificationService.send(bet.user_id, 'bet_lost', 'Bet Lost', `Your bet has been settled.`);
  }

  // Credit affiliate revenue-share commission based on net house revenue
  if (newStatus === 'won' || newStatus === 'lost') {
    const payout = newStatus === 'won' ? (bet.potential_payout ?? 0) : 0;
    AffiliateService.creditBetCommission(bet.user_id, bet.stake, payout).catch(() => {});
  }

  return sendSuccess(res, { message: `Bet settled as ${newStatus}` });
});

// POST /bets/admin/void/:id
router.post('/admin/void/:id', authenticate, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body;

  const { data: bet } = await supabase.from('bets').select('*').eq('id', id).single();
  if (!bet) return sendError(res, 'Bet not found', 404);

  if (bet.is_demo) {
    const { data: settled, error } = await supabase.from('bets').update({
      status: 'void', void_reason: reason, settled_at: new Date().toISOString(), payout: bet.stake,
    }).eq('id', id).eq('status', 'pending').select('id').maybeSingle();
    if (error || !settled) return sendError(res, 'Could not void demo bet', 409);
    return sendSuccess(res, { message: 'Demo bet voided and demo stake refunded' });
  }
  await supabase.from('bets').update({ status: 'void', void_reason: reason, settled_at: new Date().toISOString() }).eq('id', id);
  await WalletService.credit(bet.user_id, bet.stake, 'refund', undefined, undefined, 'Bet voided - stake refunded');

  return sendSuccess(res, { message: 'Bet voided and stake refunded' });
});

export default router;
