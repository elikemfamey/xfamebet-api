import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';
import { supabase } from '../config/supabase';
import { broadcastWalletUpdate } from '../socket';
import { logger } from '../utils/logger';
import { NotificationService } from './notificationService';
import { type GhanaDeposit, withGhanaWalletLock } from './ghanaDepositService';

export function paystackConfig() {
  const key = env.PAYSTACK_SECRET_KEY?.trim();
  const domain = key?.startsWith('sk_live_') ? 'live' : key?.startsWith('sk_test_') ? 'test' : null;
  if (!key || !domain || (env.NODE_ENV === 'production' && domain !== 'live')) return null;
  return { key, domain };
}

function callbackUrl(requestOrigin?: string) {
  try {
    const allowedOrigins = env.FRONTEND_URL.split(',').map(origin => origin.trim());
    const origin = process.env.PAYSTACK_RETURN_ORIGIN?.trim()
      || (requestOrigin && allowedOrigins.includes(requestOrigin) ? requestOrigin : allowedOrigins[0]);
    const url = new URL('/wallet/deposit', origin);
    if (url.protocol !== 'https:' && (env.NODE_ENV === 'production' || url.protocol !== 'http:')) return null;
    url.searchParams.set('paystack', 'return');
    return url.toString();
  } catch { return null; }
}

export function paystackCheckoutAvailable() {
  return Boolean(paystackConfig() && callbackUrl());
}

const apiBase = 'https://api.paystack.co';

export function parsePaystackJson(raw: string) {
  // Paystack IDs can exceed the safe integer range in JavaScript.
  return JSON.parse(raw.replace(/("id"\s*:\s*)([0-9]+)(?=\s*[,}])/g, '$1"$2"'));
}

export function validPaystackTransactionId(id: string) {
  return /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n;
}

async function paystackRequest(path: string, key: string, input?: Record<string, unknown>) {
  const response = await fetch(apiBase + path, {
    method: input ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${key}`, ...(input ? { 'Content-Type': 'application/json' } : {}) },
    body: input ? JSON.stringify(input) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404 && !input) return null;
  if (!response.ok) throw new Error(`Paystack responded with HTTP ${response.status}`);
  const payload = parsePaystackJson(await response.text());
  if (payload.status !== true || !payload.data) throw new Error('Invalid Paystack response');
  return payload.data;
}

export async function initializePaystackDeposit(deposit: GhanaDeposit, email: string, requestOrigin?: string) {
  const config = paystackConfig();
  const callback = callbackUrl(requestOrigin);
  if (!config || !callback || deposit.metadata.paystack_domain !== config.domain) throw new Error('Paystack configuration unavailable');
  const result = await paystackRequest('/transaction/initialize', config.key, {
    currency: 'GHS', amount: Math.round(Number(deposit.amount) * 100),
    reference: deposit.reference, email, callback_url: callback,
  });
  const checkoutUrl = new URL(result.authorization_url);
  if (result.reference !== deposit.reference || checkoutUrl.origin !== 'https://checkout.paystack.com') {
    throw new Error('Invalid Paystack checkout URL or reference');
  }
  return checkoutUrl.toString();
}

export function verifyPaystackSignature(raw: Buffer, legacy?: string, modern?: string) {
  const config = paystackConfig();
  if (!config) return false;
  const matches = (digest: Buffer, signature: string) =>
    /^[0-9a-f]{128}$/i.test(signature) && timingSafeEqual(digest, Buffer.from(signature, 'hex'));
  if (modern) {
    const secret = env.PAYSTACK_WEBHOOK_SECRET?.trim();
    const fields = modern.split(',').map(part => part.trim());
    const timestamps = fields.filter(part => part.startsWith('t='));
    const timestamp = timestamps[0]?.slice(2) ?? '';
    if (!secret?.startsWith('whsec_') || timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamp)
      || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const digest = createHmac('sha512', secret).update(timestamp + '.').update(raw).digest();
    return fields.some(part => /^v1=whk_[^:]+:/.test(part) && matches(digest, part.slice(part.indexOf(':') + 1)));
  }
  return Boolean(legacy && matches(createHmac('sha512', config.key).update(raw).digest(), legacy));
}

export async function verifyAndSettlePaystack(deposit: GhanaDeposit, webhookTransactionId?: string) {
  if (deposit.status === 'completed' && !webhookTransactionId) return 'completed';
  if (deposit.status === 'rejected') return 'failed';
  const config = paystackConfig();
  if (!config || config.domain !== deposit.metadata.paystack_domain) throw new Error('Paystack verification configuration unavailable');
  const result = await paystackRequest('/transaction/verify/' + encodeURIComponent(deposit.reference), config.key);
  if (!result) return 'pending';
  const id = String(result.id ?? '');
  if (result.reference !== deposit.reference || result.currency !== 'GHS' || result.domain !== config.domain
    || result.amount !== Math.round(Number(deposit.amount) * 100) || !validPaystackTransactionId(id)
    || (webhookTransactionId && id !== webhookTransactionId)) return 'mismatch';
  if (result.status !== 'success') return result.status === 'failed' ? 'failed' : 'pending';

  const settlement = await withGhanaWalletLock(deposit.user_id, async () => supabase.rpc('finalize_paystack_ghana_deposit', {
    p_reference: deposit.reference, p_transaction_id: id, p_amount_minor: result.amount, p_domain: config.domain,
  }));
  if (!settlement) return 'pending';
  const { data, error } = settlement;
  if (error) throw new Error('Paystack settlement could not be completed');
  if (data?.credited) {
    try { broadcastWalletUpdate(deposit.user_id, Number(data.balance)); } catch {}
    await NotificationService.send(deposit.user_id, 'deposit_approved', 'Deposit Approved',
      `Your Paystack deposit of GHS ${deposit.amount} has been credited.`)
      .catch(() => logger.warn('Paystack deposit notification failed', { depositId: deposit.id }));
  }
  return 'completed';
}

export async function findPaystackDeposit(reference: string, userId?: string) {
  let query = supabase.from('deposit_requests')
    .select('id, reference, amount, status, user_id, metadata, ghana_checkout_url')
    .eq('payment_provider', 'paystack').not('ghana_idempotency_key', 'is', null).eq('reference', reference);
  if (userId) query = query.eq('user_id', userId);
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error('Could not load Paystack deposit');
  return data as GhanaDeposit | null;
}
