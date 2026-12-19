import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { supabase } from '../config/supabase';
import { redis, REDIS_KEYS } from '../config/redis';
import { logger } from '../utils/logger';

export type GhanaProvider = 'moolre' | 'paystack';
export const GHANA_DEPOSIT_MINIMUM = 200;
export const ghanaDepositAmount = z.number()
  .min(GHANA_DEPOSIT_MINIMUM, `Minimum deposit is GHS ${GHANA_DEPOSIT_MINIMUM}`)
  .max(100000, 'Maximum deposit is GHS 100,000')
  .multipleOf(0.01, 'Enter an amount with no more than two decimal places');
export const ghanaDepositKey = z.string().uuid().optional();

export type GhanaDeposit = {
  id: string;
  reference: string;
  user_id: string;
  amount: number;
  status: string;
  metadata: Record<string, unknown>;
  ghana_checkout_url?: string | null;
};

export async function withGhanaWalletLock<T>(userId: string, settle: () => Promise<T>): Promise<T | null> {
  const key = REDIS_KEYS.WALLET_LOCK(userId);
  const owner = randomUUID();
  if (!await redis.set(key, owner, 'EX', 30, 'NX')) return null;
  try { return await settle(); }
  finally {
    await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end",
      1, key, owner).catch(() => {});
  }
}

export async function getGhanaDepositSettings() {
  const { data, error } = await supabase.from('ghana_deposit_settings')
    .select('active_provider, updated_at').eq('singleton', true).single();
  if (error) throw new Error('Could not load Ghana deposit settings');
  return data as { active_provider: GhanaProvider | null; updated_at: string };
}

export async function prepareGhanaDeposit(input: {
  userId: string; provider: GhanaProvider; amount: number; key?: string;
  accountNumber?: string; metadata: Record<string, unknown>;
}) {
  const { data, error } = await supabase.rpc('prepare_ghana_deposit', {
    p_user_id: input.userId,
    p_provider: input.provider,
    p_key: input.key ?? randomUUID(),
    p_reference: `${input.provider === 'paystack' ? 'PST' : 'MLR'}-${randomUUID()}`,
    p_amount: input.amount,
    p_account_number: input.accountNumber ?? null,
    p_metadata: input.metadata,
  });
  if (error) {
    if (error.code === 'P0001') return { error: error.message } as const;
    logger.error('Ghana deposit preparation failed', {
      provider: input.provider,
      databaseCode: error.code,
      databaseMessage: error.message,
    });
    throw new Error('Could not create Ghana deposit request');
  }
  return data as { created: boolean; deposit: GhanaDeposit; error?: never };
}
