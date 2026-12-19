import 'dotenv/config';
import { supabase } from '../config/supabase';
import { hashPassword } from '../utils/crypto';

// Clears player and operational data while retaining account identities and
// application reference/configuration records required for a clean restart.
const TABLES_TO_CLEAR = [
  'match_alert_subscriptions', 'match_events', 'simulated_matches',
  'affiliate_commission_logs', 'affiliate_referrals', 'affiliate_clicks',
  'payment_audit_logs', 'bet_selections', 'social_bet_slips', 'odds_snapshots',
  'transactions', 'ghana_deposit_settlements', 'deposit_requests', 'withdrawal_requests', 'payment_methods',
  'flutterwave_deposit_intents', 'paystack_deposit_webhooks',
  'ghana_deposit_provider_changes', 'affiliate_demo_wallets', 'user_bonus_grants',
  'notifications', 'fraud_events', 'fraud_cases', 'responsible_gambling_limits',
  'admin_logs', 'creator_profiles', 'prediction_communities', 'support_message_attachments',
  'support_messages', 'support_tickets', 'sessions', 'device_fingerprints',
  'kyc_documents', 'bets', 'risk_scores', 'provider_odds_snapshots', 'promo_codes',
  'affiliates',
  'live_fixture_mappings', 'upcoming_football_fixture_mappings',
] as const;

const TABLES_TO_TRUNCATE = [
  ...TABLES_TO_CLEAR,
  'odds_feed',
  'currency_exchange_rate_history',
] as const;

const RETAINED_USER_EMAILS = [
  'admin@xfamebet.com', 'user@xfamebet.com',
] as const;

function requireSuccess(label: string, error: unknown) {
  if (error) throw new Error(`${label} failed: ${JSON.stringify(error)}`);
}

async function clearTable(table: string) {
  const keyColumn = {
    ghana_deposit_settlements: 'deposit_id',
    flutterwave_deposit_intents: 'reference',
    paystack_deposit_webhooks: 'reference',
    affiliate_demo_wallets: 'user_id',
    live_fixture_mappings: 'canonical_event_id',
    upcoming_football_fixture_mappings: 'canonical_event_id',
  }[table] ?? 'id';
  const { error } = await supabase.from(table).delete().not(keyColumn, 'is', null);
  if ((error as { code?: string } | null)?.code === 'PGRST205') return console.log(`Skipped ${table} (table is not present)`);
  requireSuccess(`Clear ${table}`, error);
  console.log(`Cleared ${table}`);
}

async function reset() {
  if (process.env.RESET_OPERATIONAL_DATA !== 'CONFIRM') {
    throw new Error('Refusing to reset. Run with RESET_OPERATIONAL_DATA=CONFIRM.');
  }
  const expectedProjectRef = process.env.RESET_SUPABASE_PROJECT_REF;
  const configuredProjectRef = new URL(process.env.SUPABASE_URL!).hostname.split('.')[0];
  if (!expectedProjectRef || expectedProjectRef !== configuredProjectRef) {
    throw new Error('Refusing to reset. Set RESET_SUPABASE_PROJECT_REF to the Supabase project ref in SUPABASE_URL.');
  }
  console.log('Clearing player and operational data while preserving users, schema, and reference/configuration data.');
  for (const table of TABLES_TO_TRUNCATE) await clearTable(table);

  const retainedEmails = process.env.RESET_NIGERIA_TEST_EMAIL
    ? [...RETAINED_USER_EMAILS, process.env.RESET_NIGERIA_TEST_EMAIL]
    : [...RETAINED_USER_EMAILS];
  const { data: retainedUsers, error: retainedUsersError } = await supabase.from('users')
    .select('id').in('email', retainedEmails);
  requireSuccess('Find retained test users', retainedUsersError);
  const retainedUserIds = (retainedUsers ?? []).map(user => user.id);
  if (retainedUserIds.length) {
    const { error: walletsDeleteError } = await supabase.from('wallets')
      .delete().not('user_id', 'in', `(${retainedUserIds.map(id => `"${id}"`).join(',')})`);
    requireSuccess('Delete wallets for non-test users', walletsDeleteError);
  }
  const { data: usersToDelete, error: usersQueryError } = await supabase.from('users')
    .select('id').not('email', 'in', `(${retainedEmails.join(',')})`);
  requireSuccess('Find non-test users', usersQueryError);
  const userIdsToDelete = (usersToDelete ?? []).map(user => user.id);
  for (let offset = 0; offset < userIdsToDelete.length; offset += 500) {
    const userIdBatch = userIdsToDelete.slice(offset, offset + 500);
    const { error: usersDeleteError } = await supabase.from('users').delete().in('id', userIdBatch);
    requireSuccess('Delete non-test users', usersDeleteError);
    console.log(`Deleted ${userIdBatch.length} non-test users`);
  }

  const retainedAccounts = [
    { username: 'superadmin', email: 'admin@xfamebet.com', phone: '+233200000001', country: 'GH', referral_code: 'ADMIN001', role: 'super_admin', kyc_status: 'approved', account_status: 'active', email_verified: true, phone_verified: true, password_hash: await hashPassword('Admin@123456') },
    { username: 'testuser1', email: 'user@xfamebet.com', phone: '+233200000003', country: 'GH', referral_code: 'USER001', role: 'user', kyc_status: 'approved', account_status: 'active', email_verified: true, phone_verified: true, password_hash: await hashPassword('User@123456') },
  ];
  const nigeriaEmail = process.env.RESET_NIGERIA_TEST_EMAIL;
  if (nigeriaEmail) retainedAccounts.push({ username: 'ng_test_user', email: nigeriaEmail, phone: '+2348012345678', country: 'NG', referral_code: 'NGTEST01', role: 'user', kyc_status: 'approved', account_status: 'active', email_verified: true, phone_verified: true, password_hash: await hashPassword('Nigeria@123456') });
  const { error: retainedSeedError } = await supabase.from('users').upsert(retainedAccounts, { onConflict: 'email' });
  requireSuccess('Restore retained admin and test accounts', retainedSeedError);

  const { error: walletsError } = await supabase.from('wallets').update({
    balance: 0, bonus_balance: 0, cashback_balance: 0, currency: 'USD', currency_locked: false,
  }).not('id', 'is', null);
  requireSuccess('Reset wallet balances', walletsError);

  const { error: demoWalletsError } = await supabase.from('affiliate_demo_wallets').update({ balance: 50000 }).not('user_id', 'is', null);
  if ((demoWalletsError as { code?: string } | null)?.code !== 'PGRST205') {
    requireSuccess('Reset affiliate demo wallet balances', demoWalletsError);
  }

  if (nigeriaEmail) {
    const { data: nigeriaUser, error: nigeriaError } = await supabase.from('users')
      .select('id,email,country').eq('email', nigeriaEmail).single();
    requireSuccess('Create Nigerian test account', nigeriaError);
    console.log('Nigerian test account:', nigeriaUser);

    const { error: testWalletError } = await supabase.from('wallets').upsert({
      user_id: nigeriaUser!.id, balance: 0, bonus_balance: 0, cashback_balance: 0,
      currency: 'USD', currency_locked: false, frozen: false, withdrawal_frozen: false,
    }, { onConflict: 'user_id' });
    requireSuccess('Set Nigerian test wallet', testWalletError);
  }
  console.log('Operational reset complete.');
}

reset().catch((error) => { console.error(error); process.exitCode = 1; });
