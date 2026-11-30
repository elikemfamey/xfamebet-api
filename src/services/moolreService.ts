import { env } from '../config/env';
import { supabase } from '../config/supabase';
import { logger } from '../utils/logger';
import { withGhanaWalletLock } from './ghanaDepositService';

type MoolreStatus = {
  txstatus?: number | string;
  payer?: string;
  accountnumber?: string | number;
  amount?: string | number;
  value?: string | number;
  transactionid?: string | number;
  externalref?: string;
  currency?: string;
};

export type MoolreCollectionResponse = {
  code?: string;
  message?: string | null;
  data?: string;
};

export class MoolreApiError extends Error {
  constructor(public readonly providerCode: string | undefined, message: string) {
    super(message);
  }
}

export class MoolreService {
  static missingConfiguration(): string[] {
    return [
      ['MOOLRE_API_USER', env.MOOLRE_API_USER],
      ['MOOLRE_PUBLIC_KEY', env.MOOLRE_PUBLIC_KEY],
      ['MOOLRE_ACCOUNT_NUMBER', env.MOOLRE_ACCOUNT_NUMBER],
      ['MOOLRE_BUSINESS_EMAIL', env.MOOLRE_BUSINESS_EMAIL],
    ].filter(([, value]) => !value?.trim()).map(([name]) => name);
  }

  static isConfigured(): boolean {
    return this.missingConfiguration().length === 0;
  }

  private static headers() {
    return {
      'Content-Type': 'application/json',
      'X-API-USER': env.MOOLRE_API_USER.trim(),
      'X-API-PUBKEY': env.MOOLRE_PUBLIC_KEY.trim(),
    };
  }

  static async createPaymentLink(amount: number, reference: string, metadata: Record<string, unknown>, requestOrigin?: string) {
    if (!this.isConfigured()) throw new Error('Moolre is not configured');
    const allowedOrigins = env.FRONTEND_URL.split(',').map(origin => origin.trim()).filter(Boolean);
    const returnOrigin = requestOrigin && allowedOrigins.includes(requestOrigin) ? requestOrigin : allowedOrigins[0];
    if (!returnOrigin || !URL.canParse(returnOrigin)) {
      throw new Error('Moolre checkout requires a valid FRONTEND_URL');
    }
    const redirect = new URL('/wallet/deposit', returnOrigin);
    redirect.search = new URLSearchParams({ moolre: 'return', reference }).toString();
    const configuredApiUrl = env.API_URL.trim();
    const apiOrigin = env.NODE_ENV === 'production' &&
      (!/^https:\/\//i.test(configuredApiUrl) || !URL.canParse(configuredApiUrl))
      ? process.env.RENDER_EXTERNAL_URL?.trim() : configuredApiUrl;
    if (!apiOrigin || !URL.canParse(apiOrigin) || !/^https?:\/\//i.test(apiOrigin)) {
      throw new Error('Moolre checkout requires a valid public API_URL');
    }
    const callback = new URL('/api/payments/moolre/webhook', apiOrigin);
    const response = await fetch('https://api.moolre.com/embed/link', {
      signal: AbortSignal.timeout(8000),
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({
        type: 1, amount: amount.toFixed(2), email: env.MOOLRE_BUSINESS_EMAIL.trim(),
        externalref: reference, callback: callback.toString(),
        redirect: redirect.toString(), reusable: '0', expiration_time: 30,
        currency: 'GHS', accountnumber: env.MOOLRE_ACCOUNT_NUMBER.trim(), metadata,
      }),
    }).catch((error: unknown) => {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Error('Moolre checkout request timed out');
      }
      throw new Error('Could not connect to the Moolre checkout endpoint');
    });
    if (response.status >= 500 || response.status === 429 || response.status === 409) {
      throw new Error(`Moolre checkout returned HTTP ${response.status}`);
    }
    const body = await response.json().catch(() => null) as {
      status?: number | string;
      code?: string;
      message?: string | string[];
      data?: { authorization_url?: string; reference?: string } | string;
      meta?: { requestid?: string };
    } | null;
    const link = typeof body?.data === 'object' ? body.data : undefined;
    const authorizationUrl = link?.authorization_url;
    if (body?.code === 'INP02' || (response.ok && !body)) {
      throw new Error('Moolre checkout response could not confirm a new link');
    }
    if (!response.ok || Number(body?.status) !== 1 || typeof authorizationUrl !== 'string' || !authorizationUrl.trim()) {
      const message = Array.isArray(body?.message) ? body.message.join(' ').trim() : body?.message?.trim();
      logger.warn('Moolre checkout link rejected', {
        reference,
        httpStatus: response.status,
        providerStatus: body?.status,
        providerCode: body?.code,
        providerRequestId: body?.meta?.requestid ?? response.headers.get('x-request-id'),
        validationField: typeof body?.data === 'string' &&
          /^(type|amount|email|externalref|callback|redirect|reusable|expiration_time|currency|accountnumber|metadata|all)$/.test(body.data)
          ? body.data : undefined,
        hasCheckoutUrl: Boolean(authorizationUrl),
      });
      throw new MoolreApiError(body?.code, message || `Moolre checkout returned HTTP ${response.status} without a usable payment link`);
    }
    return { authorizationUrl, reference: link?.reference ?? reference };
  }

  static async getPaymentStatus(reference: string): Promise<MoolreStatus | null> {
    if (!this.isConfigured()) throw new Error('Moolre is not configured');
    const response = await fetch('https://api.moolre.com/open/transact/status', {
      signal: AbortSignal.timeout(8000),
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({ type: 1, idtype: 1, id: reference, accountnumber: env.MOOLRE_ACCOUNT_NUMBER.trim() }),
    });
    const body = await response.json().catch(() => null) as {
      status?: number | string; code?: string; data?: MoolreStatus; meta?: { requestid?: string };
    } | null;
    if (!body || !response.ok) {
      logger.warn('Moolre payment status request failed', {
        reference, httpStatus: response.status, providerCode: body?.code, providerRequestId: body?.meta?.requestid,
      });
      throw new Error('Moolre payment status is temporarily unavailable');
    }
    return Number(body.status) === 1 && body.data && typeof body.data === 'object' ? body.data : null;
  }

  static async requestMobileMoneyPayment(input: {
    amount: number; reference: string; phone: string; channel: string; otpCode?: string;
  }): Promise<MoolreCollectionResponse> {
    if (!this.isConfigured()) throw new Error('Moolre is not configured');
    const response = await fetch('https://api.moolre.com/open/transact/payment', {
      signal: AbortSignal.timeout(8000),
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({
        type: 1, channel: input.channel, currency: 'GHS', payer: input.phone,
        amount: input.amount.toFixed(2), externalref: input.reference,
        ...(input.otpCode ? { otpcode: input.otpCode } : {}), accountnumber: env.MOOLRE_ACCOUNT_NUMBER,
      }),
    });
    if (response.status >= 500) throw new Error('Moolre payment request status is uncertain');
    const body = await response.json() as { status?: number | string; code?: string; message?: string | null; data?: string };
    if (!response.ok || Number(body.status) !== 1) throw new MoolreApiError(body.code, body.message || 'Moolre payment request failed');
    return { code: body.code, message: body.message, data: body.data };
  }

  static isVerifiedSuccess(status: MoolreStatus | null, reference: string, amount: number): boolean {
    if (!status) return false;
    return Number(status.txstatus) === 1
      && String(status.accountnumber ?? '').trim() === env.MOOLRE_ACCOUNT_NUMBER.trim()
      && status.externalref === reference
      && (!status.currency || status.currency === 'GHS')
      && Number(status.amount ?? status.value) === Number(amount);
  }

  /** Verifies with Moolre's status API before the database RPC can credit funds. */
  static async verifyAndCredit(deposit: { id: string; reference: string; amount: number; user_id: string }) {
    const status = await this.getPaymentStatus(deposit.reference);
    if (Number(status?.txstatus) !== 1) return null;
    const transactionId = String(status?.transactionid ?? '').trim();
    if (!this.isVerifiedSuccess(status, deposit.reference, deposit.amount) || !transactionId) {
      logger.warn('Moolre successful payment details did not match deposit', {
        reference: deposit.reference,
        accountMatches: String(status?.accountnumber ?? '').trim() === env.MOOLRE_ACCOUNT_NUMBER.trim(),
        referenceMatches: status?.externalref === deposit.reference,
        amountMatches: Number(status?.amount ?? status?.value) === Number(deposit.amount),
        currencyMatches: !status?.currency || status.currency === 'GHS',
        hasTransactionId: Boolean(transactionId),
      });
      return null;
    }
    const settlement = await withGhanaWalletLock(deposit.user_id, async () => supabase.rpc('finalize_verified_moolre_ghana_deposit', {
      p_deposit_id: deposit.id, p_transaction_id: transactionId, p_provider_payload: status,
    }));
    if (!settlement) return null;
    const { data, error } = settlement;
    if (error) {
      logger.error('Moolre verified deposit settlement failed', {
        reference: deposit.reference, databaseCode: error.code, databaseMessage: error.message,
      });
      throw new Error('Could not settle verified Moolre deposit');
    }
    const result = data as { already_completed?: boolean; user_id?: string; amount?: number };

    // A completed Moolre collection proves control of the payer number. Promote
    // the saved method only now so an unverified number can never receive a payout.
    if (result?.user_id) {
      const { data: savedDeposit, error: depositError } = await supabase
        .from('deposit_requests')
        .select('account_number, metadata')
        .eq('id', deposit.id)
        .single();
      const metadata = (savedDeposit?.metadata ?? {}) as Record<string, unknown>;
      const paymentMethodId = typeof metadata.payment_method_id === 'string' ? metadata.payment_method_id : null;
      const hostedPayer = metadata.payment_mode === 'hosted' && typeof status?.payer === 'string'
        ? status.payer.trim().replace(/^\+?233(?=\d{9}$)/, '0') : null;
      const accountNumber = paymentMethodId ? savedDeposit?.account_number : hostedPayer;
      if (!depositError && typeof accountNumber === 'string' && /^0\d{9}$/.test(accountNumber)) {
        const methods = supabase
          .from('payment_methods')
          .update({ verified_phone: true, verified_at: new Date().toISOString() })
          .eq('user_id', result.user_id)
          .eq('account_number', accountNumber)
          .eq('status', 'active');
        const { error: methodError } = await (paymentMethodId ? methods.eq('id', paymentMethodId)
          : methods.in('method_type', ['momo_mtn', 'momo_telecel', 'momo_airteltigo']).eq('country', 'GH'));
        if (methodError) logger.warn('Moolre payment succeeded but the saved number could not be marked verified', {
          depositId: deposit.id, paymentMethodId, error: methodError.message,
        });
      } else if (depositError) {
        logger.warn('Moolre payment succeeded but its saved payment method could not be loaded', {
          depositId: deposit.id, error: depositError.message,
        });
      }
    }

    return result;
  }
}
