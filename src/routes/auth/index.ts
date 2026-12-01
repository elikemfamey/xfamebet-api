import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { supabase } from '../../config/supabase';
import { redis, REDIS_KEYS } from '../../config/redis';
import {
  hashPassword, comparePassword, signAccessToken,
  signRefreshToken, verifyRefreshToken, hashToken,
  generateReferralCode, generateOtp
} from '../../utils/crypto';
import { sendSuccess, sendError, asyncHandler } from '../../utils/response';
import { authenticate } from '../../middleware/auth';
import { authLimiter } from '../../middleware/rateLimiter';
import { validateBody } from '../../middleware/validate';
import { FraudService } from '../../services/fraudService';
import { NotificationService } from '../../services/notificationService';
import { sendOtpSms, SmsError } from '../../services/smsService';
import { env } from '../../config/env';
import { passwordResetEmailAvailable, sendPasswordResetEmail } from '../../services/passwordResetEmail';

const router = Router();

const registerSchema = z.object({
  username: z.string().min(3).max(30).regex(/^[a-zA-Z0-9_]+$/),
  email: z.string().email(),
  phone: z.string().optional(),
  password: z.string().min(8).max(100),
  country: z.string().length(2).default('GH'),
  date_of_birth: z.string().optional(),
  referral_code: z.string().optional(),
  promo_code: z.string().optional(),
});

const registerPhoneSchema = z.object({
  phone: z.string().min(10).max(20),
  password: z.string().min(8).max(100),
  country: z.string().length(2).default('GH'),
  momo_network: z.enum(['mtn', 'telecel', 'airteltigo']).optional(),
  referral_code: z.string().optional(),
  promo_code: z.string().optional(),
});

// Optional profile fields arrive from browser inputs. Treat whitespace-only
// values as omitted, then validate trimmed values with useful errors.
const optionalText = (schema: z.ZodTypeAny) => z.preprocess(
  value => typeof value === 'string' ? (value.trim() || undefined) : value,
  schema.optional(),
);
const completeProfileSchema = z.object({
  username: optionalText(z.string().min(3, 'Username must be at least 3 characters').max(30, 'Username must be 30 characters or fewer').regex(/^[a-zA-Z0-9_]+$/, 'Username can use letters, numbers, and underscores only')),
  email: optionalText(z.string().email('Enter a valid email address')),
  full_name: optionalText(z.string().max(100, 'Full name must be 100 characters or fewer')),
  date_of_birth: optionalText(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid date of birth')),
  address: optionalText(z.string().max(255, 'Address must be 255 characters or fewer')),
});

const loginSchema = z.object({
  email: z.string().optional(),
  phone: z.string().optional(),
  password: z.string(),
}).refine(d => d.email || d.phone, { message: 'Email or phone required' });

const otpSchema = z.object({
  user_id: z.string().uuid(),
  otp: z.string().length(6),
});

const resetSchema = z.object({
  email: z.string().trim().max(254).email().optional(),
  phone: z.string().trim().min(10).max(20).optional(),
}).refine(d => Boolean(d.email) !== Boolean(d.phone), { message: 'Enter either an email or a phone number' });

const resetPasswordSchema = z.object({
  token: z.string().regex(/^[a-f0-9-]{36}:\d{6}$/i, 'Enter a valid reset code'),
  password: z.string().min(8).max(100),
});

// POST /auth/register
router.post('/register', authLimiter, validateBody(registerSchema), async (req, res) => {
  const { username, email, phone, password, country, date_of_birth, referral_code, promo_code } = req.body;

  try {
    // Check age
    if (date_of_birth) {
      const dob = new Date(date_of_birth);
      const age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
      if (age < 18) {
        return sendError(res, 'You must be 18 or older to register', 400);
      }
    }

    // Check duplicate
    const { data: existing } = await supabase
      .from('users')
      .select('id')
      .or(`email.eq.${email},username.eq.${username}`)
      .single();

    if (existing) {
      return sendError(res, 'Email or username already taken', 409);
    }

    // Resolve referral
    let affiliateId: string | null = null;
    let referredById: string | null = null;
    if (referral_code) {
      const { data: refUser } = await supabase
        .from('users')
        .select('id')
        .eq('referral_code', referral_code)
        .single();
      if (refUser) {
        referredById = refUser.id;
        const { data: aff } = await supabase
          .from('affiliates')
          .select('id')
          .eq('user_id', refUser.id)
          .single();
        affiliateId = aff?.id ?? null;
      }
    }

    const password_hash = await hashPassword(password);
    const newReferralCode = generateReferralCode();

    const { data: user, error } = await supabase.from('users').insert({
      username,
      email,
      phone,
      password_hash,
      country,
      referral_code: newReferralCode,
      referred_by: referredById,
      affiliate_id: affiliateId,
      date_of_birth,
      age_verified: !!date_of_birth,
    }).select().single();

    if (error || !user) {
      return sendError(res, 'Registration failed', 500);
    }

    // Generate and store OTP
    const otp = generateOtp();
    await redis.setex(REDIS_KEYS.OTP(user.id), 600, otp);

    // Track fraud event
    await FraudService.emitEvent(user.id, 'registration', {
      ip: req.ip,
      device: req.headers['user-agent'],
      referral_code,
    });

    // Track affiliate click conversion and create referral record
    if (affiliateId && referral_code) {
      await Promise.all([
        supabase.from('affiliate_clicks')
          .update({ converted: true, converted_user_id: user.id })
          .eq('referral_code', referral_code)
          .is('converted_user_id', null)
          .order('created_at', { ascending: false })
          .limit(1),
        supabase.from('affiliate_referrals').insert({
          affiliate_id: affiliateId,
          referred_user_id: user.id,
        }),
      ]);
    }

    // Apply promo code bonus
    if (promo_code) {
      const { data: promo } = await supabase
        .from('promo_codes')
        .select('*')
        .eq('code', promo_code.toUpperCase())
        .eq('status', 'active')
        .single();

      if (promo && (!promo.usage_limit || promo.used_count < promo.usage_limit)) {
        const { data: wallet } = await supabase
          .from('wallets').select('id').eq('user_id', user.id).single();

        if (wallet) {
          await supabase.from('user_bonus_grants').insert({
            user_id: user.id,
            promo_code_id: promo.id,
            amount: promo.value,
            wagering_required: promo.value * 3,
          });
          await supabase.rpc('credit_bonus', { p_wallet_id: wallet.id, p_amount: promo.value });
          await supabase.from('promo_codes').update({ used_count: promo.used_count + 1 }).eq('id', promo.id);
        }
      }
    }

    logger.info('dev_otp', { otp, user_id: user.id });

    return sendSuccess(res, {
      user_id: user.id,
      message: 'Registration successful. Please verify your OTP.',
      otp: env.NODE_ENV !== 'production' ? otp : undefined,
    }, 201);

  } catch (err) {
    logger.error('Register error', { err });
    return sendError(res, 'Registration failed', 500);
  }
});

// POST /auth/verify-otp
router.post('/verify-otp', authLimiter, validateBody(otpSchema), async (req, res) => {
  const { user_id, otp } = req.body;

  // Pending phone registration (user not yet in DB)
  const pendingRaw = await redis.get(REDIS_KEYS.PENDING_REG(user_id));
  if (pendingRaw) {
    const pending = JSON.parse(pendingRaw) as {
      phone: string; password_hash: string; country: string; username: string;
      referral_code: string | null; promo_code: string | null; new_referral_code: string; otp: string;
    };

    if (pending.otp !== otp) return sendError(res, 'Invalid or expired OTP', 400);

    // Resolve referral
    let affiliateId: string | null = null;
    let referredById: string | null = null;
    if (pending.referral_code) {
      const { data: refUser } = await supabase.from('users').select('id').eq('referral_code', pending.referral_code).single();
      if (refUser) {
        referredById = refUser.id;
        const { data: aff } = await supabase.from('affiliates').select('id').eq('user_id', refUser.id).single();
        affiliateId = aff?.id ?? null;
      }
    }

    const { data: user, error } = await supabase.from('users').insert({
      username: pending.username,
      phone: pending.phone,
      phone_verified: true,
      password_hash: pending.password_hash,
      country: pending.country,
      referral_code: pending.new_referral_code,
      referred_by: referredById,
      affiliate_id: affiliateId,
    }).select().single();

    if (error || !user) return sendError(res, 'Registration failed', 500);

    await redis.del(REDIS_KEYS.PENDING_REG(user_id));

    // Apply promo code
    if (pending.promo_code) {
      const { data: promo } = await supabase.from('promo_codes').select('*').eq('code', pending.promo_code.toUpperCase()).eq('status', 'active').single();
      if (promo && (!promo.usage_limit || promo.used_count < promo.usage_limit)) {
        const { data: wallet } = await supabase.from('wallets').select('id').eq('user_id', user.id).single();
        if (wallet) {
          await supabase.from('user_bonus_grants').insert({ user_id: user.id, promo_code_id: promo.id, amount: promo.value, wagering_required: promo.value * 3 });
          await supabase.rpc('credit_bonus', { p_wallet_id: wallet.id, p_amount: promo.value });
          await supabase.from('promo_codes').update({ used_count: promo.used_count + 1 }).eq('id', promo.id);
        }
      }
    }

    FraudService.emitEvent(user.id, 'registration', { ip: req.ip, device: req.headers['user-agent'], phone: pending.phone }).catch(
      (err) => logger.error('verify-otp fraud event failed', { err })
    );

    if (affiliateId && pending.referral_code) {
      await Promise.all([
        supabase.from('affiliate_clicks')
          .update({ converted: true, converted_user_id: user.id })
          .eq('referral_code', pending.referral_code)
          .is('converted_user_id', null)
          .order('created_at', { ascending: false })
          .limit(1),
        supabase.from('affiliate_referrals').insert({ affiliate_id: affiliateId, referred_user_id: user.id }),
      ]);
    }

    return sendSuccess(res, { message: 'OTP verified successfully' });
  }

  // Existing DB user OTP (email registration, re-verification, etc.)
  const storedOtp = await redis.get(REDIS_KEYS.OTP(user_id));
  if (!storedOtp || storedOtp !== otp) return sendError(res, 'Invalid or expired OTP', 400);

  await supabase.from('users').update({ phone_verified: true }).eq('id', user_id);
  await redis.del(REDIS_KEYS.OTP(user_id));

  return sendSuccess(res, { message: 'OTP verified successfully' });
});

// Normalise a raw phone string and look up user
async function findUserByPhone(rawPhone: string) {
  // 1. Exact match
  const { data: exact } = await supabase.from('users').select('*').eq('phone', rawPhone).single();
  if (exact) return exact;

  // 2. Add leading + if missing and retry
  if (!rawPhone.startsWith('+')) {
    const { data: withPlus } = await supabase.from('users').select('*').eq('phone', `+${rawPhone}`).single();
    if (withPlus) return withPlus;
  }

  return null;
}

// POST /auth/login
router.post('/login', authLimiter, validateBody(loginSchema), async (req, res) => {
  const { email, phone, password } = req.body;

  const user = email
    ? (await supabase.from('users').select('*').eq('email', email).single()).data
    : await findUserByPhone(phone);

  if (!user || !user.password_hash) {
    return sendError(res, 'Invalid credentials', 401);
  }

  if (user.account_status === 'banned') {
    return sendError(res, 'Account has been banned', 403);
  }

  if (user.account_status === 'suspended') {
    return sendError(res, 'Account is suspended', 403);
  }

  const valid = await comparePassword(password, user.password_hash);
  if (!valid) {
    await FraudService.emitEvent(user.id, 'failed_login', { ip: req.ip });
    return sendError(res, 'Invalid credentials', 401);
  }

  const sessionId = uuidv4();
  const accessToken = signAccessToken({ userId: user.id, role: user.role, sessionId });
  const refreshToken = signRefreshToken({ userId: user.id, sessionId });

  // Store session in Redis (7 days)
  await redis.setex(REDIS_KEYS.SESSION(sessionId), 7 * 24 * 3600, JSON.stringify({
    userId: user.id,
    role: user.role,
  }));

  // Store session in DB
  await supabase.from('sessions').insert({
    id: sessionId,
    user_id: user.id,
    token_hash: hashToken(accessToken),
    ip_address: req.ip,
    user_agent: req.headers['user-agent'],
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  });

  await supabase.from('users').update({
    last_login_at: new Date().toISOString(),
    last_login_ip: req.ip,
  }).eq('id', user.id);

  await FraudService.emitEvent(user.id, 'login', { ip: req.ip, device: req.headers['user-agent'] });

  return sendSuccess(res, {
    access_token: accessToken,
    refresh_token: refreshToken,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      phone: user.phone,
      role: user.role,
      kyc_status: user.kyc_status,
      account_status: user.account_status,
      two_fa_enabled: user.two_fa_enabled,
      country: user.country,
      referral_code: user.referral_code,
    },
  });
});

// POST /auth/refresh
router.post('/refresh', async (req, res) => {
  const { refresh_token } = req.body;
  if (!refresh_token) return sendError(res, 'Refresh token required', 400);

  try {
    const payload = verifyRefreshToken(refresh_token);
    const sessionData = await redis.get(REDIS_KEYS.SESSION(payload.sessionId));
    if (!sessionData) return sendError(res, 'Session expired', 401);

    const session = JSON.parse(sessionData);
    const newSessionId = uuidv4();
    const newAccessToken = signAccessToken({ userId: session.userId, role: session.role, sessionId: newSessionId });
    const newRefreshToken = signRefreshToken({ userId: session.userId, sessionId: newSessionId });

    await redis.del(REDIS_KEYS.SESSION(payload.sessionId));
    await redis.setex(REDIS_KEYS.SESSION(newSessionId), 7 * 24 * 3600, JSON.stringify(session));

    return sendSuccess(res, { access_token: newAccessToken, refresh_token: newRefreshToken });
  } catch {
    return sendError(res, 'Invalid refresh token', 401);
  }
});

// POST /auth/logout
router.post('/logout', authenticate, async (req, res) => {
  await redis.del(REDIS_KEYS.SESSION(req.user!.sessionId));
  await supabase.from('sessions')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', req.user!.sessionId);
  return sendSuccess(res, { message: 'Logged out successfully' });
});

const RESET_CODE_TTL = 600;

// Check attempts and consume a valid code atomically, including concurrent confirmations.
const consumeResetCode = `
  if redis.call('EXISTS', KEYS[1]) == 0 then return nil end
  local accountKey = redis.call('HGET', KEYS[1], 'accountKey')
  if redis.call('GET', accountKey) ~= KEYS[1] then return nil end
  if redis.call('HGET', KEYS[1], 'digest') == ARGV[1] then
    local details = redis.call('HGET', KEYS[1], 'details')
    redis.call('DEL', KEYS[1], accountKey)
    return details
  end
  if redis.call('HINCRBY', KEYS[1], 'attempts', 1) >= 5 then redis.call('DEL', KEYS[1]) end
  return nil
`;

router.post('/reset-password', authLimiter, validateBody(resetSchema), asyncHandler(async (req, res) => {
  const { email, phone } = req.body;
  const channel = email ? 'email' : 'phone';
  if (email && !passwordResetEmailAvailable()) {
    return sendError(res, 'Email reset is temporarily unavailable. Try your phone number.', 503);
  }
  if (!email && (env.NODE_ENV !== 'production' || !env.AT_API_KEY)) {
    return sendError(res, 'SMS reset is temporarily unavailable. Try your email address.', 503);
  }

  const identifier = email ? email.toLowerCase() : phone;
  const cooldown = await redis.set('pwd_reset_cooldown:' + hashToken(channel + ':' + identifier), '1', 'EX', 60, 'NX');
  if (!cooldown) return sendError(res, 'Please wait 60 seconds before requesting another reset code', 429);

  const challenge = uuidv4();
  const respond = () => sendSuccess(res, {
    message: 'If that account exists and can receive a code, it will be sent.',
    user_id: challenge,
  });
  const query = supabase.from('users').select('id, email, phone, country');
  const { data: user, error } = email
    ? await query.ilike('email', email.replace(/[%_*\\]/g, '\\$&')).maybeSingle()
    : await query.eq('phone', phone).maybeSingle();
  if (error) {
    logger.error('Password reset account lookup failed', { code: error.code });
    return respond();
  }
  const recipient = user?.[channel];
  if (!user || !recipient) return respond();

  const otp = generateOtp();
  const key = 'pwd_reset_challenge:' + challenge;
  const accountKey = 'pwd_reset_current:' + user.id;
  const details = JSON.stringify({ userId: user.id, channel, recipient });
  const writes = await redis.multi()
    .hset(key, 'digest', hashToken(challenge + ':' + otp), 'details', details, 'accountKey', accountKey)
    .expire(key, RESET_CODE_TTL)
    .set(accountKey, key, 'EX', RESET_CODE_TTL)
    .exec();
  if (!writes || writes.some(([error]) => error)) throw new Error('Could not store password reset challenge');
  try {
    if (email) await sendPasswordResetEmail(recipient, otp);
    else await sendOtpSms(recipient, otp, user.country ?? 'GH');
  } catch {
    await redis.del(key);
    logger.error('Password reset delivery failed', { channel });
  }
  return respond();
}));

router.post('/reset-password/confirm', authLimiter, validateBody(resetPasswordSchema), asyncHandler(async (req, res) => {
  const { token, password } = req.body;
  const [challenge] = token.split(':');
  const raw = await redis.eval(consumeResetCode, 1, 'pwd_reset_challenge:' + challenge, hashToken(token));
  if (typeof raw !== 'string') return sendError(res, 'Invalid or expired reset code', 400);

  const { userId, channel, recipient } = JSON.parse(raw) as { userId: string; channel: 'email' | 'phone'; recipient: string };
  const hash = await hashPassword(password);
  const { data: updated, error } = await supabase.from('users').update({ password_hash: hash })
    .eq('id', userId).eq(channel, recipient).select('id').maybeSingle();
  if (error) {
    logger.error('Password reset update failed', { code: error.code });
    return sendError(res, 'Could not reset your password. Request a new code and try again.', 503);
  }
  if (!updated) return sendError(res, 'Invalid or expired reset code', 400);

  const sessions = await redis.keys('session:*');
  for (const key of sessions) {
    const data = await redis.get(key);
    if (data && JSON.parse(data).userId === userId) await redis.del(key);
  }

  return sendSuccess(res, { message: 'Password reset successful' });
}));

// GET /auth/me
router.get('/me', authenticate, async (req, res) => {
  const { data: user } = await supabase
    .from('users')
    .select('id, username, email, phone, country, referral_code, kyc_status, account_status, role, date_of_birth, two_fa_enabled, email_verified, created_at')
    .eq('id', req.user!.id)
    .single();

  if (!user) return sendError(res, 'User not found', 404);
  return sendSuccess(res, user);
});

// POST /auth/send-otp
router.post('/send-otp', authenticate, async (req, res) => {
  const { data: user } = await supabase.from('users').select('phone, country').eq('id', req.user!.id).single();
  if (!user?.phone) return sendError(res, 'No phone number on this account', 400);

  const cooldown = await redis.get(REDIS_KEYS.OTP_COOLDOWN(user.phone));
  if (cooldown) return sendError(res, 'Please wait 60 seconds before requesting another OTP', 429);

  const otp = generateOtp();
  await redis.setex(REDIS_KEYS.OTP(req.user!.id), 600, otp);
  await redis.setex(REDIS_KEYS.OTP_COOLDOWN(user.phone), 60, '1');
  try {
    await sendOtpSms(user.phone, otp, user.country ?? 'GH');
  } catch (smsErr) {
    const e = smsErr instanceof SmsError ? smsErr : new SmsError('SMS delivery failed. Please try again.', false);
    logger.error('send-otp sms failed', { smsErr, phone: user.phone });
    return sendError(res, e.permanent ? 'SMS is blocked on this number by your carrier.' : 'SMS delivery failed. Please try again.', 503);
  }

  return sendSuccess(res, { message: 'OTP sent' });
});

// POST /auth/register-phone — phone + password → write directly to DB (no OTP)
router.post('/register-phone', authLimiter, validateBody(registerPhoneSchema), async (req, res) => {
  const { phone, password, country, momo_network, referral_code, promo_code } = req.body;

  try {
    const { data: existing } = await supabase.from('users').select('id').eq('phone', phone).single();
    if (existing) return sendError(res, 'Phone number already registered', 409);

    const suffix = Math.random().toString(36).slice(2, 7);
    const username = `user_${phone.replace(/\D/g, '').slice(-6)}_${suffix}`;
    const password_hash = await hashPassword(password);
    const newReferralCode = generateReferralCode();

    let affiliateId: string | null = null;
    let referredById: string | null = null;
    if (referral_code) {
      const { data: refUser } = await supabase.from('users').select('id').eq('referral_code', referral_code).single();
      if (refUser) {
        referredById = refUser.id;
        const { data: aff } = await supabase.from('affiliates').select('id').eq('user_id', refUser.id).single();
        affiliateId = aff?.id ?? null;
      }
    }

    const { data: user, error } = await supabase.from('users').insert({
      username,
      phone,
      phone_verified: true,
      password_hash,
      country,
      referral_code: newReferralCode,
      referred_by: referredById,
      affiliate_id: affiliateId,
    }).select().single();

    if (error || !user) return sendError(res, 'Registration failed', 500);

    // Ghana registrations use the sign-up phone as their initial MoMo method.
    // It remains deposit-only until Moolre confirms the first completed payment.
    if (country === 'GH' && momo_network) {
      const digits = phone.replace(/\D/g, '');
      const localPhone = digits.startsWith('233') && digits.length === 12
        ? `0${digits.slice(3)}`
        : digits.length === 10 && digits.startsWith('0') ? digits : null;
      const methodTypes = {
        mtn: 'momo_mtn', telecel: 'momo_telecel', airteltigo: 'momo_airteltigo',
      } as const;
      if (localPhone) {
        const { error: methodError } = await supabase.from('payment_methods').insert({
          user_id: user.id,
          method_type: methodTypes[momo_network as keyof typeof methodTypes],
          country: 'GH',
          provider: momo_network,
          account_number: localPhone,
          account_name: 'Registration phone',
          is_default: true,
          status: 'active',
          verified_phone: false,
        });
        if (methodError) logger.error('registration default MoMo method failed', { userId: user.id, methodError });
      }
    }

    if (promo_code) {
      const { data: promo } = await supabase.from('promo_codes').select('*').eq('code', promo_code.toUpperCase()).eq('status', 'active').single();
      if (promo && (!promo.usage_limit || promo.used_count < promo.usage_limit)) {
        const { data: wallet } = await supabase.from('wallets').select('id').eq('user_id', user.id).single();
        if (wallet) {
          await supabase.from('user_bonus_grants').insert({ user_id: user.id, promo_code_id: promo.id, amount: promo.value, wagering_required: promo.value * 3 });
          await supabase.rpc('credit_bonus', { p_wallet_id: wallet.id, p_amount: promo.value });
          await supabase.from('promo_codes').update({ used_count: promo.used_count + 1 }).eq('id', promo.id);
        }
      }
    }

    if (affiliateId && referral_code) {
      await Promise.all([
        supabase.from('affiliate_clicks')
          .update({ converted: true, converted_user_id: user.id })
          .eq('referral_code', referral_code)
          .is('converted_user_id', null)
          .order('created_at', { ascending: false })
          .limit(1),
        supabase.from('affiliate_referrals').insert({ affiliate_id: affiliateId, referred_user_id: user.id }),
      ]);
    }

    FraudService.emitEvent(user.id, 'registration', { ip: req.ip, device: req.headers['user-agent'], phone }).catch(
      (err) => logger.error('register-phone fraud event failed', { err })
    );

    return sendSuccess(res, {
      user_id: user.id,
      otp_required: false,
      message: 'Registration successful.',
    }, 201);
  } catch (err) {
    logger.error('register-phone error', { err });
    return sendError(res, 'Registration failed', 500);
  }
});

// POST /auth/resend-otp — unauthenticated resend during registration
const resendOtpSchema = z.object({ user_id: z.string().uuid() });

router.post('/resend-otp', authLimiter, validateBody(resendOtpSchema), async (req, res) => {
  const { user_id } = req.body;

  // Pending registration (user not yet in DB)
  const pendingRaw = await redis.get(REDIS_KEYS.PENDING_REG(user_id));
  if (pendingRaw) {
    const pending = JSON.parse(pendingRaw) as { phone: string; country: string; otp: string; [key: string]: unknown };

    const cooldown = await redis.get(REDIS_KEYS.OTP_COOLDOWN(pending.phone));
    if (cooldown) return sendError(res, 'Please wait 60 seconds before requesting another OTP', 429);

    const otp = generateOtp();
    pending.otp = otp;
    // Reset the 10-min TTL with updated OTP
    await redis.setex(REDIS_KEYS.PENDING_REG(user_id), 600, JSON.stringify(pending));
    await redis.setex(REDIS_KEYS.OTP_COOLDOWN(pending.phone), 60, '1');
    let smsSent = true;
    let smsErrMsg = 'SMS delivery failed. Please try again shortly.';
    try {
      await sendOtpSms(pending.phone, otp, pending.country ?? 'GH');
    } catch (smsErr) {
      const e = smsErr instanceof SmsError ? smsErr : new SmsError('SMS delivery failed. Please try again.', false);
      logger.error('resend-otp sms failed', { smsErr, phone: pending.phone });
      smsSent = false;
      if (e.permanent) smsErrMsg = 'SMS is blocked on this number by your carrier. Please contact support.';
    }

    return sendSuccess(res, {
      sms_sent: smsSent,
      message: smsSent ? 'OTP resent' : smsErrMsg,
      otp: env.NODE_ENV !== 'production' ? otp : undefined,
    }, smsSent ? 200 : 503);
  }

  // Fallback: existing DB user (e.g. email-registered user needing phone OTP)
  const { data: user } = await supabase.from('users').select('phone, country, phone_verified').eq('id', user_id).single();
  if (!user?.phone) return sendError(res, 'Registration session expired. Please start over.', 404);
  if (user.phone_verified) return sendError(res, 'Phone already verified', 400);

  const cooldown = await redis.get(REDIS_KEYS.OTP_COOLDOWN(user.phone));
  if (cooldown) return sendError(res, 'Please wait 60 seconds before requesting another OTP', 429);

  const otp = generateOtp();
  await redis.setex(REDIS_KEYS.OTP(user_id), 600, otp);
  await redis.setex(REDIS_KEYS.OTP_COOLDOWN(user.phone), 60, '1');
  try {
    await sendOtpSms(user.phone, otp, user.country ?? 'GH');
  } catch (smsErr) {
    const e = smsErr instanceof SmsError ? smsErr : new SmsError('SMS delivery failed. Please try again.', false);
    logger.error('resend-otp (db user) sms failed', { smsErr, phone: user.phone });
    const msg = e.permanent
      ? 'SMS is blocked on this number by your carrier. Please contact support.'
      : 'SMS delivery failed. Please try again shortly.';
    return sendError(res, msg, 503);
  }

  return sendSuccess(res, {
    message: 'OTP resent',
    otp: env.NODE_ENV !== 'production' ? otp : undefined,
  });
});

// POST /auth/verify-otp also marks phone_verified after phone registration
// Handled by existing /verify-otp route — no change needed

// POST /auth/complete-profile — Step 3: fill in username, email, DOB etc. (requires auth)
router.post('/complete-profile', authenticate, validateBody(completeProfileSchema), async (req, res) => {
  const { username, email, full_name, date_of_birth, address } = req.body;

  try {
    if (username) {
      const { data: taken } = await supabase.from('users').select('id').eq('username', username).neq('id', req.user!.id).single();
      if (taken) return sendError(res, 'Username already taken', 409);
    }
    if (email) {
      const { data: taken } = await supabase.from('users').select('id').eq('email', email).neq('id', req.user!.id).single();
      if (taken) return sendError(res, 'Email already in use', 409);
    }
    if (date_of_birth) {
      const dob = new Date(date_of_birth);
      const age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
      if (age < 18) return sendError(res, 'You must be 18 or older', 400);
    }

    const updates: Record<string, unknown> = {};
    if (username) updates.username = username;
    if (email) updates.email = email;
    if (full_name) updates.full_name = full_name;
    if (date_of_birth) { updates.date_of_birth = date_of_birth; updates.age_verified = true; }
    if (address) updates.address = address;

    if (Object.keys(updates).length === 0) return sendSuccess(res, { message: 'No changes' });

    const { error } = await supabase.from('users').update(updates).eq('id', req.user!.id);
    if (error) return sendError(res, 'Profile update failed', 500);

    return sendSuccess(res, { message: 'Profile updated successfully' });
  } catch (err) {
    logger.error('complete-profile error', { err });
    return sendError(res, 'Profile update failed', 500);
  }
});

export default router;

// helper (referenced from index but defined here for access)
const logger = { info: (m: string, d?: unknown) => console.log(`[AUTH] ${m}`, d), error: (m: string, d?: unknown) => console.error(`[AUTH] ${m}`, d) };
