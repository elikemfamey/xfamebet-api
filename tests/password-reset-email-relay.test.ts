import { env } from '../src/config/env';
import { passwordResetEmailAvailable, sendPasswordResetEmail } from '../src/services/passwordResetEmail';

jest.mock('../src/config/env', () => ({
  env: {
    SUPABASE_URL: 'https://test.supabase.co',
    PASSWORD_RESET_EMAIL_RELAY_SECRET: 'test-only-secret-at-least-32-characters',
  },
}));

afterEach(() => jest.restoreAllMocks());

test('sends the existing reset code to the configured Supabase function over HTTPS', async () => {
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  expect(passwordResetEmailAvailable()).toBe(true);
  await sendPasswordResetEmail('player@example.test', '123456');

  const [url, request] = fetchMock.mock.calls[0];
  expect(String(url)).toBe('https://test.supabase.co/functions/v1/password-reset-email');
  expect(request).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${env.PASSWORD_RESET_EMAIL_RELAY_SECRET}` },
    body: JSON.stringify({ recipient: 'player@example.test', code: '123456' }),
  });
});

test('treats rejection by the relay as a delivery failure', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 502 }));
  await expect(sendPasswordResetEmail('player@example.test', '123456')).rejects.toThrow('HTTP 502');
});
