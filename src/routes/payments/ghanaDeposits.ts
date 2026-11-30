import express, { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../../config/supabase';
import { authenticate, authorize } from '../../middleware/auth';
import { paymentLimiter } from '../../middleware/rateLimiter';
import { validateBody } from '../../middleware/validate';
import { MoolreService } from '../../services/moolreService';
import { GHANA_DEPOSIT_MINIMUM, getGhanaDepositSettings, ghanaDepositAmount, ghanaDepositKey, prepareGhanaDeposit } from '../../services/ghanaDepositService';
import { findPaystackDeposit, initializePaystackDeposit, parsePaystackJson, paystackCheckoutAvailable, paystackConfig,
  validPaystackTransactionId, verifyAndSettlePaystack, verifyPaystackSignature } from '../../services/paystackDepositService';
import { asyncHandler, sendError, sendSuccess } from '../../utils/response';

const router = Router();
const superAdmin = authorize('super_admin');
const settingsInput = z.object({ active_provider: z.enum(['moolre', 'paystack']).nullable() });
const checkoutInput = z.object({ amount: ghanaDepositAmount, idempotency_key: ghanaDepositKey.unwrap() });
const referencePattern = /^PST-[0-9a-f-]{36}$/i;
const providerConfiguration = () => ({ moolre: MoolreService.isConfigured(), paystack: paystackCheckoutAvailable() });

router.get('/ghana/availability', asyncHandler(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const settings = await getGhanaDepositSettings();
  const provider = settings.active_provider;
  return sendSuccess(res, { provider: provider && providerConfiguration()[provider] ? provider : null, minimum: GHANA_DEPOSIT_MINIMUM, maximum: 100000 });
}));

router.get('/admin/ghana-deposit-provider', authenticate, superAdmin, asyncHandler(async (_req, res) => {
  return sendSuccess(res, { ...await getGhanaDepositSettings(), configured: providerConfiguration() });
}));

router.patch('/admin/ghana-deposit-provider', authenticate, superAdmin, validateBody(settingsInput), asyncHandler(async (req, res) => {
  const { active_provider } = req.body as z.infer<typeof settingsInput>;
  const configured = providerConfiguration();
  if (active_provider && !configured[active_provider]) return sendError(res, 'Provider server configuration is incomplete', 409);
  const { data, error } = await supabase.rpc('set_ghana_deposit_provider', {
    p_provider: active_provider, p_admin_id: req.user!.id,
  });
  if (error) return sendError(res, 'Could not update the deposit provider', 500);
  return sendSuccess(res, { active_provider: data.active_provider, updated_at: data.updated_at, configured });
}));

router.post('/paystack/initialize', authenticate, paymentLimiter, validateBody(checkoutInput), asyncHandler(async (req, res) => {
  const config = paystackConfig();
  if (!config || !paystackCheckoutAvailable()) return sendError(res, 'Paystack is unavailable', 503);
  const userId = req.user!.id;
  const { data: user, error: userError } = await supabase.from('users').select('email').eq('id', userId).single();
  if (userError || !z.string().email().safeParse(user?.email).success) return sendError(res, 'A valid account email is required', 400);
  const { amount, idempotency_key } = req.body as z.infer<typeof checkoutInput>;
  const prepared = await prepareGhanaDeposit({
    userId, provider: 'paystack', amount, key: idempotency_key, metadata: { paystack_domain: config.domain },
  });
  if (prepared.error !== undefined) return sendError(res, prepared.error, 409);
  const deposit = prepared.deposit;
  if (deposit.status !== 'pending') return sendSuccess(res, { reference: deposit.reference, status: deposit.status === 'completed' ? 'completed' : 'failed' });
  if (deposit.ghana_checkout_url) return sendSuccess(res, { reference: deposit.reference, authorization_url: deposit.ghana_checkout_url });

  const { data: claimed, error: claimError } = await supabase.from('deposit_requests')
    .update({ ghana_attempted_at: new Date().toISOString() }).eq('id', deposit.id).eq('status', 'pending')
    .is('ghana_checkout_url', null)
    .or(`ghana_attempted_at.is.null,ghana_attempted_at.lt.${new Date(Date.now() - 15000).toISOString()}`)
    .select('id').maybeSingle();
  if (claimError) return sendError(res, 'Could not start Paystack checkout', 500);
  if (!claimed) return sendSuccess(res, { reference: deposit.reference, status: 'pending' }, 202);

  try {
    const authorization_url = await initializePaystackDeposit(deposit, user!.email, req.get('origin'));
    await supabase.from('deposit_requests').update({ ghana_checkout_url: authorization_url }).eq('id', deposit.id);
    return sendSuccess(res, { reference: deposit.reference, authorization_url }, 201);
  } catch {
    return sendSuccess(res, { reference: deposit.reference, status: 'pending' }, 202);
  }
}));

router.post('/paystack/:reference/verify', authenticate, paymentLimiter, asyncHandler(async (req, res) => {
  if (!referencePattern.test(req.params.reference)) return sendError(res, 'Deposit not found', 404);
  const deposit = await findPaystackDeposit(req.params.reference, req.user!.id);
  if (!deposit) return sendError(res, 'Deposit not found', 404);
  const status = await verifyAndSettlePaystack(deposit);
  return sendSuccess(res, { status, reference: deposit.reference });
}));

export const paystackWebhook = Router();
paystackWebhook.post('/', express.raw({ type: 'application/json', limit: '256kb', inflate: false }), asyncHandler(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !verifyPaystackSignature(req.body, req.get('x-paystack-signature'), req.get('paystack-signature'))) {
    return sendError(res, 'Invalid Paystack signature', 401);
  }
  let event: { event?: string; data?: { reference?: string; id?: string } };
  try { event = parsePaystackJson(req.body.toString('utf8')); }
  catch { return sendError(res, 'Invalid Paystack webhook', 400); }
  const reference = event?.data?.reference;
  const transactionId = String(event?.data?.id ?? '');
  if (event?.event !== 'charge.success' || typeof reference !== 'string' || !referencePattern.test(reference)
    || !validPaystackTransactionId(transactionId)) return res.sendStatus(200);
  const deposit = await findPaystackDeposit(reference);
  if (!deposit) return res.sendStatus(200);
  const eventKey = { reference, transaction_id: transactionId };
  const { error: saveError } = await supabase.from('paystack_deposit_webhooks')
    .upsert(eventKey, { onConflict: 'reference,transaction_id', ignoreDuplicates: true });
  if (saveError) return sendError(res, 'Could not record Paystack event', 503);
  const { data: saved, error: lookupError } = await supabase.from('paystack_deposit_webhooks')
    .select('processed_at').match(eventKey).single();
  if (lookupError) return sendError(res, 'Could not check Paystack event', 503);
  if (!saved.processed_at) {
    const status = await verifyAndSettlePaystack(deposit, transactionId);
    if (status === 'pending') return sendError(res, 'Paystack verification is pending', 503);
    const { error } = await supabase.from('paystack_deposit_webhooks')
      .update({ processed_at: new Date().toISOString() }).match(eventKey);
    if (error) return sendError(res, 'Could not mark Paystack event processed', 503);
  }
  return res.sendStatus(200);
}));

export default router;
