import type { Router } from 'express';

const user = { id: 'account-id', email: 'player@example.test', phone: '0241234567', country: 'GH' };
const mockFind = jest.fn();
const mockSave = jest.fn();
const mockSendEmail = jest.fn();
const mockSendSms = jest.fn();
const mockEmailAvailable = jest.fn();
const mockRedis = {
  set: jest.fn(), multi: jest.fn(), eval: jest.fn(),
  del: jest.fn(), keys: jest.fn(), get: jest.fn(),
};
const mockLookupFilter = jest.fn(() => ({ maybeSingle: mockFind }));
const mockUpdateFilter = jest.fn();

jest.mock('../src/config/supabase', () => ({
  supabase: {
    from: () => ({
      select: () => ({ ilike: mockLookupFilter, eq: mockLookupFilter }),
      update: mockUpdateFilter,
    }),
  },
}));
jest.mock('../src/config/redis', () => ({ redis: mockRedis }));
jest.mock('../src/config/env', () => ({ env: { NODE_ENV: 'production', AT_API_KEY: 'test' } }));
jest.mock('../src/middleware/auth', () => ({ authenticate: jest.fn() }));
jest.mock('../src/middleware/rateLimiter', () => ({ authLimiter: jest.fn() }));
jest.mock('../src/services/fraudService', () => ({}));
jest.mock('../src/services/notificationService', () => ({}));
jest.mock('../src/services/smsService', () => ({ sendOtpSms: mockSendSms }));
jest.mock('../src/services/passwordResetEmail', () => ({
  passwordResetEmailAvailable: mockEmailAvailable,
  sendPasswordResetEmail: mockSendEmail,
}));
jest.mock('../src/utils/crypto', () => ({
  generateOtp: () => '123456',
  hashToken: (token: string) => 'digest:' + token,
  hashPassword: async () => 'new-hash',
}));

const router = require('../src/routes/auth').default as Router;
const transaction = { hset: jest.fn(), expire: jest.fn(), set: jest.fn(), exec: jest.fn() };

function callReset(path: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const route = router.stack.find(layer => layer.route?.path === path)!.route;
  const handler = route.stack[route.stack.length - 1].handle;
  return new Promise((resolve, reject) => {
    const res = {
      status(status: number) {
        return { json: (response: unknown) => resolve({ status, body: response }) };
      },
    };
    handler({ body }, res, reject);
  });
}

beforeEach(() => {
  mockFind.mockResolvedValue({ data: user });
  mockEmailAvailable.mockReturnValue(true);
  mockSendEmail.mockResolvedValue(undefined);
  mockSendSms.mockResolvedValue(undefined);
  mockRedis.set.mockResolvedValue('OK');
  mockRedis.multi.mockReturnValue(transaction);
  transaction.hset.mockReturnValue(transaction);
  transaction.expire.mockReturnValue(transaction);
  transaction.set.mockReturnValue(transaction);
  transaction.exec.mockResolvedValue([[null, 1], [null, 1], [null, 'OK']]);
  mockRedis.keys.mockResolvedValue(['session:account']);
  mockRedis.get.mockResolvedValue(JSON.stringify({ userId: user.id }));
  mockSave.mockResolvedValue({ data: { id: user.id } });
  const filter = { eq: jest.fn().mockReturnThis(), select: () => ({ maybeSingle: mockSave }) };
  mockUpdateFilter.mockReturnValue(filter);
});

test('email sends a six-digit code to the stored address and stores a ten-minute challenge', async () => {
  const result = await callReset('/reset-password', { email: 'PLAYER@example.test' });
  const challenge = result.body.data.user_id;
  expect(result.status).toBe(200);
  expect(challenge).not.toBe(user.id);
  expect(mockSendEmail).toHaveBeenCalledWith(user.email, '123456');
  expect(mockSendSms).not.toHaveBeenCalled();
  expect(transaction.expire).toHaveBeenCalledWith('pwd_reset_challenge:' + challenge, 600);
});

test('phone sends the code by SMS', async () => {
  const result = await callReset('/reset-password', { phone: user.phone });
  expect(result.status).toBe(200);
  expect(mockSendSms).toHaveBeenCalledWith(user.phone, '123456', user.country);
  expect(mockSendEmail).not.toHaveBeenCalled();
});

test('unknown accounts receive the same response shape without sending a code', async () => {
  mockFind.mockResolvedValue({ data: null });
  const result = await callReset('/reset-password', { email: 'missing@example.test' });
  expect(result.status).toBe(200);
  expect(result.body.data.user_id).toEqual(expect.any(String));
  expect(mockSendEmail).not.toHaveBeenCalled();
});

test('delivery failure deletes the challenge', async () => {
  mockSendEmail.mockRejectedValue(new Error('SMTP unavailable'));
  const result = await callReset('/reset-password', { email: user.email });
  expect(result.status).toBe(200);
  expect(mockRedis.del).toHaveBeenCalledWith('pwd_reset_challenge:' + result.body.data.user_id);
});

test('a consumed valid code changes the password and revokes the account session', async () => {
  mockRedis.eval.mockResolvedValueOnce(JSON.stringify({ userId: user.id, channel: 'email', recipient: user.email }))
    .mockResolvedValueOnce(null);
  const body = { token: '295f2f25-2d4b-4077-8340-2e1809e344c7:123456', password: 'replacement-password' };
  expect((await callReset('/reset-password/confirm', body)).status).toBe(200);
  expect(mockUpdateFilter).toHaveBeenCalledWith({ password_hash: 'new-hash' });
  expect(mockRedis.del).toHaveBeenCalledWith('session:account');
  expect((await callReset('/reset-password/confirm', body)).status).toBe(400);
  expect(mockUpdateFilter).toHaveBeenCalledTimes(1);
});
